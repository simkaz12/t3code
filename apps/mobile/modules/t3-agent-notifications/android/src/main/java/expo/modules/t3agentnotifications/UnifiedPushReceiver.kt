package expo.modules.t3agentnotifications

import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.UnifiedPush
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

class UnifiedPushReceiver : PushService() {
  override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
    val selected = UnifiedPushNotifications.selectedDistributor(this) ?: return
    if (!endpoint.temporary && UnifiedPush.getAckDistributor(this) == selected) {
      UnifiedPushNotifications.acceptEndpoint(this, instance, endpoint)
    }
  }

  override fun onMessage(message: PushMessage, instance: String) {
    UnifiedPushNotifications.receive(this, instance, message)
  }

  override fun onRegistrationFailed(reason: FailedReason, instance: String) {
    UnifiedPushNotifications.setState(this, instance, "failed", reason.name)
  }

  override fun onUnregistered(instance: String) {
    UnifiedPushNotifications.setState(this, instance, "unregistered")
  }

  override fun onTempUnavailable(instance: String) {
    UnifiedPushNotifications.setState(this, instance, "unavailable")
  }
}
