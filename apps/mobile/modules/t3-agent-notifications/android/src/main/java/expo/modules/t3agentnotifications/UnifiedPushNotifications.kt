package expo.modules.t3agentnotifications

import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.util.AtomicFile
import org.json.JSONException
import org.json.JSONObject
import org.unifiedpush.android.connector.UnifiedPush
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage
import java.io.File
import java.io.FileNotFoundException
import java.util.UUID
import java.util.concurrent.CopyOnWriteArraySet

internal object UnifiedPushNotifications {
  private const val STORE = "t3-unified-push"
  private const val DISTRIBUTOR = "distributor"
  private const val REGISTRATIONS = "registrations"
  private const val MAX_PAYLOAD_BYTES = 4096
  private val phases = setOf("completed", "failed", "waiting_for_input", "waiting_for_approval")
  private val listeners = CopyOnWriteArraySet<(String) -> Unit>()

  fun addListener(listener: (String) -> Unit) {
    listeners.add(listener)
  }

  fun removeListener(listener: (String) -> Unit) {
    listeners.remove(listener)
  }

  fun distributors(context: Context): List<Map<String, String>> =
    UnifiedPush.getDistributors(context).filter { it != context.packageName }.map { packageName ->
      val label = try {
        val info = context.packageManager.getApplicationInfo(packageName, 0)
        context.packageManager.getApplicationLabel(info).toString()
      } catch (_: PackageManager.NameNotFoundException) {
        packageName
      }
      mapOf("packageName" to packageName, "label" to label)
    }

  @Synchronized
  fun selectedDistributor(context: Context): String? = load(context).opt(DISTRIBUTOR) as? String

  @Synchronized
  fun selectDistributor(context: Context, packageName: String?): Boolean {
    if (packageName != null &&
      (packageName == context.packageName || packageName !in UnifiedPush.getDistributors(context))
    ) {
      return false
    }
    if (packageName != selectedDistributor(context)) {
      val registrations = records(context)
      save(context, JSONObject().put(DISTRIBUTOR, packageName))
      registrations.forEach { AgentNotifications.clearUnifiedPushAlerts(context, it.environmentId) }
      try {
        UnifiedPush.removeDistributor(context)
      } finally {
        registrations.forEach { notifyChange(it.environmentId) }
      }
    }
    return true
  }

  @Synchronized
  fun register(
    context: Context,
    environmentId: String,
    scheme: String,
    retry: Boolean
  ): Map<String, String> {
    val current = read(context, environmentId)
    val creating = current == null || (retry && current.state == "unregistered")
    val instance = if (creating) {
      beginRegistration(
        context,
        environmentId,
        scheme
      )
    } else {
      checkNotNull(current).instance
    }
    val distributor = selectedDistributor(context)
    if (distributor == null || distributor !in UnifiedPush.getDistributors(context)) {
      setState(context, instance, "failed", "distributor-unavailable")
    } else if (retry || creating) {
      try {
        if (current?.state != "registered") setState(context, instance, "pending")
        UnifiedPush.saveDistributor(context, distributor)
        UnifiedPush.register(context, instance)
      } catch (_: Exception) {
        setState(context, instance, "failed", "connector-error")
      }
    }
    return checkNotNull(registration(context, environmentId))
  }

  @Synchronized
  fun unregister(context: Context, environmentId: String) {
    val current = read(context, environmentId) ?: return
    val state = load(context)
    state.optJSONObject(REGISTRATIONS)?.remove(environmentId)
    save(context, state)
    AgentNotifications.clearUnifiedPushAlerts(context, environmentId)
    try {
      UnifiedPush.unregister(context, current.instance)
    } finally {
      notifyChange(environmentId)
    }
  }

  @Synchronized
  fun registrations(context: Context): List<Map<String, String>> =
    records(context).map { it.data }

  @Synchronized
  fun registration(context: Context, environmentId: String): Map<String, String>? =
    read(context, environmentId)?.data

  @Synchronized
  fun beginRegistration(context: Context, environmentId: String, scheme: String): String {
    val instance = "$environmentId:${UUID.randomUUID()}"
    write(context, Registration(environmentId, instance, scheme, mapOf("state" to "pending")))
    return instance
  }

  @Synchronized
  fun acceptEndpoint(context: Context, instance: String, endpoint: PushEndpoint) {
    if (endpoint.temporary) return
    val current =
      forInstance(context, instance)?.takeUnless { it.state == "unregistered" } ?: return
    val keys = endpoint.pubKeySet
    if (keys == null || keys.pubKey.isBlank() || keys.auth.isBlank() || endpoint.url.isBlank()) {
      setState(context, instance, "failed", "missing-encryption-keys")
      return
    }
    write(
      context,
      current.copy(
        details = mapOf(
          "state" to "registered",
          "endpoint" to endpoint.url,
          "p256dh" to keys.pubKey,
          "auth" to keys.auth
        )
      )
    )
  }

  @Synchronized
  fun setState(context: Context, instance: String, state: String, error: String? = null) {
    val current =
      forInstance(context, instance)?.takeUnless { it.state == "unregistered" } ?: return
    if (state == "unregistered") {
      AgentNotifications.clearUnifiedPushAlerts(context, current.environmentId)
    }
    val details = if (error == null) {
      mapOf("state" to state)
    } else {
      mapOf("state" to state, "error" to error)
    }
    write(context, current.copy(details = details))
  }

  @Synchronized
  fun receive(context: Context, instance: String, message: PushMessage) {
    if (!message.decrypted || message.content.size !in 1..MAX_PAYLOAD_BYTES) return
    val registration = forInstance(context, instance)?.takeIf { it.state == "registered" } ?: return
    val payload = parsePayload(message.content, registration.environmentId) ?: return
    val threadId =
      (payload.opt("threadId") as? String)?.takeIf { it.isNotBlank() && it == it.trim() } ?: return
    val alertId =
      (payload.opt("alert_id") as? String)?.takeIf { it.isNotBlank() && '\n' !in it } ?: return
    val title = payload.opt("alert_title") as? String ?: return
    val body = payload.opt("alert_body") as? String ?: return
    val emittedAt = payload.timestamp("emittedAt") ?: return
    val expiresAt = payload.timestamp("expiresAt") ?: return
    val group = "${Uri.encode(registration.environmentId)}/${Uri.encode(threadId)}"
    AgentNotifications.receiveUnifiedPush(
      context,
      registration.environmentId,
      registration.scheme,
      emittedAt,
      expiresAt,
      mapOf(
        "alert_id" to alertId,
        "alert_title" to title,
        "alert_body" to body,
        "alert_group" to "unified-push:$group",
        "updated_at" to emittedAt.toString(),
        "alert_path" to "/threads/$group"
      )
    )
  }

  private fun parsePayload(content: ByteArray, environmentId: String): JSONObject? {
    val payload = try {
      JSONObject(content.toString(Charsets.UTF_8))
    } catch (_: JSONException) {
      return null
    }
    if (payload.opt("version") != 1 || payload.opt("source") != "unified-push" ||
      payload.opt("environmentId") != environmentId || payload.opt("phase") !in phases
    ) {
      return null
    }
    return payload
  }

  private fun JSONObject.timestamp(key: String): Long? = when (val value = opt(key)) {
    is Int -> value.toLong()
    is Long -> value
    else -> null
  }

  private data class Registration(
    val environmentId: String,
    val instance: String,
    val scheme: String,
    val details: Map<String, String>
  ) {
    val state get() = details["state"]
    val data get() = details + ("environmentId" to environmentId)
  }

  private fun file(context: Context) = AtomicFile(File(context.noBackupFilesDir, STORE))

  private fun load(context: Context): JSONObject = try {
    JSONObject(file(context).readFully().toString(Charsets.UTF_8))
  } catch (_: FileNotFoundException) {
    JSONObject()
  }

  private fun save(context: Context, state: JSONObject) {
    val file = file(context)
    val output = file.startWrite()
    try {
      output.write(state.toString().toByteArray(Charsets.UTF_8))
      file.finishWrite(output)
    } catch (error: Exception) {
      file.failWrite(output)
      throw error
    }
  }

  private fun records(context: Context): List<Registration> {
    val records = load(context).optJSONObject(REGISTRATIONS) ?: return emptyList()
    return records.keys().asSequence().map { decode(it, records.getJSONObject(it)) }.toList()
  }

  private fun forInstance(context: Context, instance: String): Registration? =
    read(context, instance.substringBeforeLast(':'))?.takeIf { it.instance == instance }

  private fun read(context: Context, environmentId: String): Registration? {
    val data =
      load(context).optJSONObject(REGISTRATIONS)?.optJSONObject(environmentId) ?: return null
    return decode(environmentId, data)
  }

  private fun decode(environmentId: String, data: JSONObject): Registration {
    val details = data.getJSONObject("details")
    return Registration(
      environmentId,
      data.getString("instance"),
      data.getString("scheme"),
      details.keys().asSequence().associateWith { details.getString(it) }
    )
  }

  private fun write(context: Context, registration: Registration) {
    val state = load(context)
    val registrations = state.optJSONObject(REGISTRATIONS) ?: JSONObject()
    val current = registrations.optJSONObject(registration.environmentId)
    if (current != null && decode(registration.environmentId, current) == registration) return
    val encoded = JSONObject().apply {
      put("instance", registration.instance)
      put("scheme", registration.scheme)
      put("details", JSONObject(registration.details))
    }
    registrations.put(registration.environmentId, encoded)
    save(context, state.put(REGISTRATIONS, registrations))
    notifyChange(registration.environmentId)
  }

  private fun notifyChange(environmentId: String) {
    listeners.forEach { it(environmentId) }
  }
}
