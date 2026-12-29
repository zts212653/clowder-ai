package ai.clowder.app

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat

object NotificationHelper {
    const val CHANNEL_ALERTS = "clowder_alerts"
    const val CHANNEL_KEEPALIVE = "clowder_keepalive"
    const val KEEPALIVE_NOTIFICATION_ID = 1001

    const val EXTRA_NOTIFY_HOST_ID = "clowder_notify_host_id"
    const val EXTRA_NOTIFY_TOPIC_ID = "clowder_notify_topic_id"

    fun ensureChannels(context: Context) {
        val mgr = context.getSystemService(NotificationManager::class.java) ?: return
        val alerts = NotificationChannel(
            CHANNEL_ALERTS,
            context.getString(R.string.channel_alerts_name),
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = context.getString(R.string.channel_alerts_desc)
            enableVibration(true)
        }
        val keepAlive = NotificationChannel(
            CHANNEL_KEEPALIVE,
            context.getString(R.string.channel_keepalive_name),
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = context.getString(R.string.channel_keepalive_desc)
            setShowBadge(false)
        }
        mgr.createNotificationChannel(alerts)
        mgr.createNotificationChannel(keepAlive)
    }

    fun isPermissionGranted(context: Context): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS,
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) return false
        }
        return NotificationManagerCompat.from(context).areNotificationsEnabled()
    }

    fun showAlert(
        context: Context,
        tag: String,
        title: String,
        body: String,
        hostId: String?,
        topicId: String?,
    ) {
        if (!isPermissionGranted(context)) return
        ensureChannels(context)

        val tapIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            if (!hostId.isNullOrBlank()) putExtra(EXTRA_NOTIFY_HOST_ID, hostId)
            if (!topicId.isNullOrBlank()) putExtra(EXTRA_NOTIFY_TOPIC_ID, topicId)
        }
        val reqCode = tag.hashCode() and 0x7fffffff
        val pending = PendingIntent.getActivity(
            context,
            reqCode,
            tapIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val notif = NotificationCompat.Builder(context, CHANNEL_ALERTS)
            .setSmallIcon(R.drawable.ic_stat_clowder)
            .setContentTitle(title.ifBlank { context.getString(R.string.app_name) })
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setAutoCancel(true)
            .setContentIntent(pending)
            .build()

        NotificationManagerCompat.from(context).notify(tag, alertNotificationId(tag), notif)
    }

    fun clearAlert(context: Context, tag: String) {
        if (tag.isBlank()) return
        NotificationManagerCompat.from(context).cancel(tag, alertNotificationId(tag))
    }

    fun buildKeepAliveNotification(context: Context, title: String, subtitle: String): Notification {
        ensureChannels(context)
        val openIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openPending = PendingIntent.getActivity(
            context,
            KEEPALIVE_NOTIFICATION_ID,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val stopIntent = Intent(context, RelayKeepAliveService::class.java).apply {
            action = RelayKeepAliveService.ACTION_STOP
        }
        val stopPending = PendingIntent.getService(
            context,
            KEEPALIVE_NOTIFICATION_ID + 1,
            stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        return NotificationCompat.Builder(context, CHANNEL_KEEPALIVE)
            .setSmallIcon(R.drawable.ic_stat_clowder)
            .setContentTitle(title.ifBlank { context.getString(R.string.keepalive_default_title) })
            .setContentText(subtitle.ifBlank { context.getString(R.string.keepalive_default_body) })
            .setOngoing(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setContentIntent(openPending)
            .addAction(0, context.getString(R.string.keepalive_action_stop), stopPending)
            .build()
    }

    private fun alertNotificationId(tag: String): Int =
        2000 + (tag.hashCode() and 0x3fffffff)
}
