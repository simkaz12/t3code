package expo.modules.t3agentnotifications

import android.content.ActivityNotFoundException
import android.content.Intent
import android.os.Build
import android.provider.Settings
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class T3AgentNotificationsModule : Module() {
  private val registrationChangeListener: (String) -> Unit = { environmentId ->
    sendEvent("onUnifiedPushRegistrationChange", mapOf("environmentId" to environmentId))
  }

  override fun definition() = ModuleDefinition {
    Name("T3AgentNotifications")
    Events("onUnifiedPushRegistrationChange")

    OnStartObserving("onUnifiedPushRegistrationChange") {
      UnifiedPushNotifications.addListener(registrationChangeListener)
    }

    OnStopObserving("onUnifiedPushRegistrationChange") {
      UnifiedPushNotifications.removeListener(registrationChangeListener)
    }

    OnDestroy { UnifiedPushNotifications.removeListener(registrationChangeListener) }

    Function("configure") {
        deviceId: String,
        userId: String,
        scheme: String,
        ongoingEnabled: Boolean
      ->
      appContext.reactContext?.let {
        AgentNotifications.configure(it, deviceId, userId, scheme, ongoingEnabled)
      }
    }

    Function("clear") {
      appContext.reactContext?.let { AgentNotifications.clear(it) }
    }

    Function("showShowcaseActivity") { scheme: String, data: Map<String, String> ->
      appContext.reactContext?.let { AgentNotifications.showcase(it, scheme, data) }
    }

    Function("setThreadOnScreen") { path: String? ->
      AgentNotifications.setThreadOnScreen(path)
    }

    Function("setFirebaseMessagingAutoInitEnabled") { enabled: Boolean ->
      AgentNotifications.setFirebaseMessagingAutoInitEnabled(appContext.reactContext, enabled)
    }

    Function("getUnifiedPushDistributors") {
      appContext.reactContext?.let(UnifiedPushNotifications::distributors).orEmpty()
    }

    Function("getUnifiedPushDistributor") {
      appContext.reactContext?.let(UnifiedPushNotifications::selectedDistributor)
    }

    Function("selectUnifiedPushDistributor") { packageName: String? ->
      appContext.reactContext?.let { UnifiedPushNotifications.selectDistributor(it, packageName) }
        ?: false
    }

    Function("getUnifiedPushRegistrations") {
      appContext.reactContext?.let(UnifiedPushNotifications::registrations).orEmpty()
    }

    Function("getUnifiedPushRegistration") { environmentId: String ->
      appContext.reactContext?.let { UnifiedPushNotifications.registration(it, environmentId) }
    }

    Function("registerUnifiedPushEnvironment") {
        environmentId: String,
        scheme: String,
        retry: Boolean
      ->
      appContext.reactContext?.let {
        UnifiedPushNotifications.register(it, environmentId, scheme, retry)
      }
    }

    Function("unregisterUnifiedPushEnvironment") { environmentId: String ->
      appContext.reactContext?.let { UnifiedPushNotifications.unregister(it, environmentId) }
    }

    Function("openLiveUpdateSettings") {
      val context = appContext.reactContext
      if (context == null || Build.VERSION.SDK_INT < 36) {
        false
      } else {
        try {
          context.startActivity(
            Intent(Settings.ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS)
              .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
              .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          )
          true
        } catch (_: ActivityNotFoundException) {
          false
        }
      }
    }
  }
}
