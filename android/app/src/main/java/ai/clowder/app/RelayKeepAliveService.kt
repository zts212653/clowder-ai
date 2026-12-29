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
        const val ACTION_STOP = "ai.clowder.app.action.KEEPALIVE_STOP"
        const val ACTION_STATE_CHANGED = "ai.clowder.app.action.KEEPALIVE_STATE_CHANGED"

        private const val PREFS_NAME = "clowder_android_prefs"
        private const val KEY_KEEP_ALIVE = "keep_alive_enabled"

        // Activity and Service callbacks run on the main thread. singleTop can
        // still have overlapping instances when opened from another task.
        @Volatile
        private var webViews = 0
        private var isRunning = false

        fun attach() {
            webViews++
        }

        fun detach(context: Context) {
            if (--webViews == 0) stop(context, disable = false)
        }

        internal fun shouldRun(action: String?, owners: Int, enabled: Boolean) =
            action == ACTION_START && owners > 0 && enabled

        private fun optedIn(context: Context) =
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getBoolean(KEY_KEEP_ALIVE, false)

        fun isEnabled(context: Context) =
            webViews > 0 && optedIn(context) && NotificationHelper.isPermissionGranted(context)

        private fun setEnabledPref(context: Context, enabled: Boolean) {
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(KEY_KEEP_ALIVE, enabled)
                .apply()
        }

        fun start(context: Context) {
            if (webViews == 0) return
            setEnabledPref(context, true)
            restore(context)
        }

        fun restore(context: Context) {
            if (isRunning || !isEnabled(context)) return
            val intent = Intent(context, RelayKeepAliveService::class.java).setAction(ACTION_START)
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

        fun stop(context: Context, disable: Boolean = true) {
            if (disable) setEnabledPref(context, false)
            isRunning = false
            context.stopService(Intent(context, RelayKeepAliveService::class.java))
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        if (!shouldRun(action, webViews, optedIn(this))) {
            isRunning = false
            if (action == ACTION_STOP) {
                setEnabledPref(this, false)
                sendBroadcast(Intent(ACTION_STATE_CHANGED).setPackage(packageName))
            }
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf(startId)
            return START_NOT_STICKY
        }

        val notif = NotificationHelper.buildKeepAliveNotification(this, "", "")
        val fgsType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
        } else {
            0
        }
        ServiceCompat.startForeground(this, NotificationHelper.KEEPALIVE_NOTIFICATION_ID, notif, fgsType)
        isRunning = true
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        isRunning = false
        stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }
}
