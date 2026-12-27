package ai.clowder.app

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * Optional low-priority Foreground Service that keeps the app process alive
 * while the screen is locked so the WebView E2EE relay/LAN tunnel can continue
 * receiving alerts and approvals without relying on Google FCM.
 */
class RelayKeepAliveService : Service() {
    companion object {
        const val ACTION_START = "ai.clowder.app.action.KEEPALIVE_START"
        const val ACTION_UPDATE = "ai.clowder.app.action.KEEPALIVE_UPDATE"
        const val ACTION_STOP = "ai.clowder.app.action.KEEPALIVE_STOP"
        const val ACTION_STATE_CHANGED = "ai.clowder.app.action.KEEPALIVE_STATE_CHANGED"

        const val EXTRA_TITLE = "title"
        const val EXTRA_SUBTITLE = "subtitle"

        private const val PREFS_NAME = "clowder_android_prefs"
        private const val KEY_KEEP_ALIVE = "keep_alive_enabled"

        @Volatile
        var isRunning: Boolean = false
            private set

        fun isEnabled(context: Context): Boolean =
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .getBoolean(KEY_KEEP_ALIVE, false)

        fun setEnabledPref(context: Context, enabled: Boolean) {
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(KEY_KEEP_ALIVE, enabled)
                .apply()
        }

        fun start(context: Context, title: String? = null, subtitle: String? = null) {
            setEnabledPref(context, true)
            val intent = Intent(context, RelayKeepAliveService::class.java).apply {
                action = ACTION_START
                if (!title.isNullOrBlank()) putExtra(EXTRA_TITLE, title)
                if (!subtitle.isNullOrBlank()) putExtra(EXTRA_SUBTITLE, subtitle)
            }
            ContextCompat.startForegroundService(context, intent)
        }

        fun updateStatus(context: Context, title: String, subtitle: String) {
            if (!isRunning) return
            val notif = NotificationHelper.buildKeepAliveNotification(context, title, subtitle)
            if (NotificationHelper.isPermissionGranted(context)) {
                NotificationManagerCompat.from(context)
                    .notify(NotificationHelper.KEEPALIVE_NOTIFICATION_ID, notif)
            }
        }

        fun stop(context: Context) {
            setEnabledPref(context, false)
            context.stopService(Intent(context, RelayKeepAliveService::class.java))
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            setEnabledPref(this, false)
            isRunning = false
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            sendBroadcast(Intent(ACTION_STATE_CHANGED).setPackage(packageName))
            return START_NOT_STICKY
        }

        val title = intent?.getStringExtra(EXTRA_TITLE)
            ?: getString(R.string.keepalive_default_title)
        val subtitle = intent?.getStringExtra(EXTRA_SUBTITLE)
            ?: getString(R.string.keepalive_default_body)

        val notif = NotificationHelper.buildKeepAliveNotification(this, title, subtitle)
        val fgsType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
        } else {
            0
        }
        ServiceCompat.startForeground(this, NotificationHelper.KEEPALIVE_NOTIFICATION_ID, notif, fgsType)
        isRunning = true
        return START_STICKY
    }

    override fun onDestroy() {
        isRunning = false
        super.onDestroy()
    }
}
