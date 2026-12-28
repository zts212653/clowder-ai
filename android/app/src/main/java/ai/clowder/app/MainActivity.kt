package ai.clowder.app

import android.Manifest
import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Process
import android.provider.MediaStore
import android.provider.Settings
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.Lifecycle
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity(), AndroidBridgeHost {
    private lateinit var rootContainer: FrameLayout
    private lateinit var webView: WebView
    private lateinit var shareInbox: ShareInbox
    private lateinit var assetServer: LocalAssetServer
    private lateinit var bridge: AndroidBridge

    private val shareExecutor = Executors.newSingleThreadExecutor()
    private var fileUploadCallback: ValueCallback<Array<Uri>>? = null
    private lateinit var cameraFiles: CameraFiles
    private var requestedCapture: CameraCapture? = null
    private var videoRequest: VideoRequest? = null
    private var savedCameraState = false
    private var lastBackPressAt = 0L
    private var pendingEnableKeepAlive = false
    private var pendingInstallApk: File? = null
    private var lastTransport: String? = null
    private var networkCallbackRegistered = false

    private val qrLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val obj = JSONObject().put("type", "qr_result")
            if (result.resultCode == RESULT_OK) {
                val value = result.data?.getStringExtra(QrScannerActivity.EXTRA_QR_VALUE)
                if (!value.isNullOrBlank()) obj.put("value", value) else obj.put("cancelled", true)
            } else {
                val err = result.data?.getStringExtra(QrScannerActivity.EXTRA_QR_ERROR)
                if (!err.isNullOrBlank()) obj.put("error", err) else obj.put("cancelled", true)
            }
            bridge.emitEvent(obj.toString())
        }

    private val cameraLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            if (!cameraFiles.busy) return@registerForActivityResult
            val direct = videoRequest?.direct == true
            val ok = result.resultCode == RESULT_OK
            val address = result.data?.data?.toString()
            val readFlag = Intent.FLAG_GRANT_READ_URI_PERMISSION
            val target = try {
                cameraFiles.prepareVideoCopy(ok, address, ((result.data?.flags ?: 0) and readFlag) != 0)
            } catch (_: Exception) {
                failCamera()
                return@registerForActivityResult
            }
            if (target == null || address == null) {
                finishCamera(ok, reportEmpty = ok)
            } else {
                shareExecutor.execute {
                    val uri = Uri.parse(address)
                    val copied = copyCameraVideo(
                        target,
                        { checkUriPermission(uri, Process.myPid(), Process.myUid(), readFlag) == PackageManager.PERMISSION_GRANTED },
                        { contentResolver.getType(uri) },
                        { contentResolver.openInputStream(uri) },
                        direct = direct,
                    )
                    runOnUiThread {
                        if (!isDestroyed) finishCamera(copied, reportEmpty = true)
                    }
                }
            }
        }

    private fun finishCamera(success: Boolean, reportEmpty: Boolean) {
        val file = cameraFiles.complete(success)
        val request = videoRequest
        videoRequest = null
        if (request != null && file != null && cameraFiles.remember(request.draftKey, file.name) &&
            fileUploadCallback == null) {
            // The system recreated the Activity while the camera was in front.
            Toast.makeText(this, R.string.capture_available, Toast.LENGTH_LONG).show()
            return
        }
        if (reportEmpty && file == null) {
            Toast.makeText(this, R.string.capture_missing, Toast.LENGTH_LONG).show()
        }
        deliverCapture(file)
    }

    private fun deliverCapture(file: java.io.File?) {
        val cb = fileUploadCallback ?: return
        fileUploadCallback = null
        val local = webView.url?.let { assetServer.isAppOrigin(Uri.parse(it)) } == true
        cb.onReceiveValue(file?.takeIf { local }?.let {
            arrayOf(FileProvider.getUriForFile(this, "$packageName.camera", it))
        })
    }

    override fun onVideoAccepted(key: String, name: String) {
        cameraFiles.accepted(key, name)
    }

    private fun offerRecovery(request: VideoRequest) {
        AlertDialog.Builder(this)
            .setMessage(R.string.capture_recover)
            .setPositiveButton(R.string.capture_use) { _, _ ->
                videoRequest = null
                val file = cameraFiles.recoveredVideo(request.draftKey)
                when {
                    file == null -> Toast.makeText(this, R.string.capture_missing, Toast.LENGTH_LONG).show()
                    !request.direct && file.length() > MAX_CAMERA_COPY_BYTES ->
                        Toast.makeText(this, R.string.capture_needs_direct, Toast.LENGTH_LONG).show()
                    else -> return@setPositiveButton deliverCapture(file)
                }
                deliverCapture(null)
            }
            .setNegativeButton(R.string.capture_new) { _, _ -> requestCamera(CameraCapture.VIDEO) }
            .setOnCancelListener { videoRequest = null; deliverCapture(null) }
            .show()
    }

    private fun requestCamera(mode: CameraCapture) {
        requestedCapture = mode
        try {
            cameraPermission.launch(Manifest.permission.CAMERA)
        } catch (_: Exception) {
            failCamera()
        }
    }

    private val cameraPermission =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            val mode = requestedCapture ?: return@registerForActivityResult
            requestedCapture = null
            if (granted) launchCamera(mode) else failCamera()
        }

    private fun launchCamera(mode: CameraCapture) {
        try {
            val output = FileProvider.getUriForFile(this, "$packageName.camera", cameraFiles.begin(mode))
            cameraLauncher.launch(Intent(mode.action).apply {
                putExtra(MediaStore.EXTRA_OUTPUT, output)
                clipData = ClipData.newRawUri("capture", output)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
                if (mode == CameraCapture.VIDEO) videoRequest.sizeHint()?.let {
                    putExtra(MediaStore.EXTRA_SIZE_LIMIT, it)
                }
            })
        } catch (_: Exception) {
            failCamera()
        }
    }

    private fun showCameraError() {
        Toast.makeText(this, R.string.camera_unavailable, Toast.LENGTH_SHORT).show()
    }

    private fun failCamera() {
        requestedCapture = null
        videoRequest = null
        cameraFiles.complete(false)
        val cb = fileUploadCallback
        fileUploadCallback = null
        showCameraError()
        cb?.onReceiveValue(null)
    }

    private val fileChooserLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val cb = fileUploadCallback
            fileUploadCallback = null
            if (cb == null) return@registerForActivityResult
            if (result.resultCode != RESULT_OK || result.data == null) {
                cb.onReceiveValue(null)
                return@registerForActivityResult
            }
            val data = result.data!!
            val uris = ArrayList<Uri>()
            data.clipData?.let { clip ->
                for (i in 0 until clip.itemCount) {
                    clip.getItemAt(i)?.uri?.let { uris.add(it) }
                }
            }
            if (uris.isEmpty()) {
                data.data?.let { uris.add(it) }
            }
            cb.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
        }

    private val notifPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            if (granted && pendingEnableKeepAlive) RelayKeepAliveService.start(this)
            pendingEnableKeepAlive = false
            syncKeepAlive()
        }

    private val keepAliveStateReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            syncKeepAlive()
        }
    }

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            dispatchCurrentTransport()
        }

        override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
            dispatchCurrentTransport(caps)
        }

        override fun onLost(network: Network) {
            dispatchCurrentTransport()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        NotificationHelper.ensureChannels(this)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        @Suppress("DEPRECATION")
        window.statusBarColor = Color.TRANSPARENT
        @Suppress("DEPRECATION")
        window.navigationBarColor = Color.TRANSPARENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode =
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                        WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
                    } else {
                        WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
                    }
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            @Suppress("DEPRECATION")
            window.isStatusBarContrastEnforced = false
            window.isNavigationBarContrastEnforced = false
        }

        cameraFiles = CameraFiles(cacheDir)
        savedInstanceState?.getBundle("savedVideos")?.let { videos ->
            for (key in videos.keySet()) cameraFiles.remember(key, videos.getString(key))
        }
        savedInstanceState?.getString("videoDraft")?.let { key ->
            if (cameraFiles.restorePending(savedInstanceState.getString("pendingVideo"))) {
                videoRequest = VideoRequest(key, savedInstanceState.getBoolean("directVideo"))
            }
        }
        shareInbox = ShareInbox(applicationContext)
        assetServer = LocalAssetServer(applicationContext, shareInbox)
        bridge = AndroidBridge(applicationContext, this, shareInbox)

        rootContainer = FrameLayout(this).apply {
            setBackgroundColor(ContextCompat.getColor(this@MainActivity, R.color.clowder_bg))
        }
        webView = createConfiguredWebView()
        rootContainer.addView(
            webView,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )
        setContentView(rootContainer)
        installInsetsHandler()
        installBackDispatcher()
        registerNetworkObserver()

        val filter = IntentFilter(RelayKeepAliveService.ACTION_STATE_CHANGED)
        ContextCompat.registerReceiver(this, keepAliveStateReceiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)

        handleIncomingIntent(intent)
        webView.loadUrl("${LocalAssetServer.ORIGIN}/")
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        webView.onResume()
        webView.resumeTimers()
        RelayKeepAliveService.restore(this)
        bridge.emitStateChanged()
        resumePendingApkInstall()
    }

    override fun onPause() {
        super.onPause()
        if (!RelayKeepAliveService.isEnabled(this)) webView.onPause()
    }

    private fun syncKeepAlive() {
        if (!lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
            if (RelayKeepAliveService.isEnabled(this)) webView.onResume() else webView.onPause()
        }
        bridge.emitStateChanged()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        savedCameraState = true
        outState.putBundle("savedVideos", Bundle().apply {
            cameraFiles.savedVideos().forEach { (key, name) -> putString(key, name) }
        })
        videoRequest?.let {
            outState.putString("videoDraft", it.draftKey)
            outState.putBoolean("directVideo", it.direct)
            outState.putString("pendingVideo", cameraFiles.pendingName)
        }
    }

    override fun onDestroy() {
        runCatching { unregisterReceiver(keepAliveStateReceiver) }
        unregisterNetworkObserver()
        fileUploadCallback?.onReceiveValue(null)
        fileUploadCallback = null
        pendingInstallApk = null
        shareExecutor.shutdownNow()
        bridge.shutdown()
        rootContainer.removeView(webView)
        webView.destroy()
        cameraFiles.close(keepSaved = savedCameraState && !isFinishing)
        super.onDestroy()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createConfiguredWebView(): WebView {
        if (BuildConfig.DEBUG) {
            WebView.setWebContentsDebuggingEnabled(true)
        }
        return WebView(this).apply {
            setBackgroundColor(Color.TRANSPARENT)
            overScrollMode = WebView.OVER_SCROLL_NEVER
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                allowFileAccess = false
                allowContentAccess = true
                setSupportMultipleWindows(false)
                mediaPlaybackRequiresUserGesture = false
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                cacheMode = WebSettings.LOAD_DEFAULT
                textZoom = 100
            }
            bridge.attachWebView(this)
            webViewClient = createWebViewClient()
            webChromeClient = createWebChromeClient()
        }
    }

    private fun createWebViewClient(): WebViewClient = object : WebViewClient() {
        override fun shouldInterceptRequest(
            view: WebView,
            request: WebResourceRequest,
        ): WebResourceResponse? = assetServer.intercept(request.url, request.isForMainFrame)

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val uri = request.url ?: return true
            if (assetServer.isAppOrigin(uri)) return LocalAssetServer.isSharePath(uri.path)
            if (!uri.host.isNullOrBlank() &&
                LocalAssetServer.canOpenExternal(uri.scheme, request.isForMainFrame, request.hasGesture())
            ) {
                runCatching { CustomTabsIntent.Builder().build().launchUrl(this@MainActivity, uri) }
            }
            return true
        }

        override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
            super.onPageStarted(view, url, favicon)
            bridge.resetPageReady()
            if (cameraFiles.busy) deliverCapture(null)
        }
    }

    // QR capture uses CameraX. Keep WebChromeClient's default denial of web permissions.
    private fun createWebChromeClient(): WebChromeClient = object : WebChromeClient() {
        override fun onShowFileChooser(
            webView: WebView?,
            filePathCallback: ValueCallback<Array<Uri>>?,
            fileChooserParams: FileChooserParams?,
        ): Boolean {
            val request = bridge.videoRequests.take()
            if (filePathCallback == null || fileUploadCallback != null || cameraFiles.busy) return false
            fileUploadCallback = filePathCallback
            val allowMultiple = fileChooserParams?.mode == FileChooserParams.MODE_OPEN_MULTIPLE
            val acceptTypes = fileChooserParams?.acceptTypes?.filter { it.isNotBlank() }.orEmpty()
            val capture = CameraCapture.forInput(fileChooserParams?.isCaptureEnabled == true, allowMultiple, acceptTypes)
            if (capture != null) {
                if (webView?.url?.let { assetServer.isAppOrigin(Uri.parse(it)) } != true) {
                    fileUploadCallback = null
                    return false
                }
                videoRequest = request?.takeIf { capture == CameraCapture.VIDEO }
                val video = videoRequest
                if (video != null && cameraFiles.recoveredVideo(video.draftKey) != null) {
                    offerRecovery(video)
                } else {
                    requestCamera(capture)
                }
                return true
            }
            val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = if (acceptTypes.size == 1) acceptTypes[0] else "*/*"
                if (acceptTypes.size > 1) {
                    putExtra(Intent.EXTRA_MIME_TYPES, acceptTypes.toTypedArray())
                }
                putExtra(Intent.EXTRA_ALLOW_MULTIPLE, allowMultiple)
            }
            return try {
                fileChooserLauncher.launch(Intent.createChooser(intent, null))
                true
            } catch (_: Exception) {
                fileUploadCallback = null
                false
            }
        }
    }

    private fun installInsetsHandler() {
        ViewCompat.setOnApplyWindowInsetsListener(rootContainer) { v, insets ->
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            val sys = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
            )
            // Keep WebView full-bleed behind transparent status/nav bars so sheet backdrops
            // dim smoothly edge-to-edge; only shrink bottom when the soft keyboard is visible.
            v.setPadding(0, 0, 0, ime.bottom)
            val density = resources.displayMetrics.density.coerceAtLeast(1f)
            val topDp = kotlin.math.ceil(sys.top / density).toInt()
            val bottomDp = if (ime.bottom > 0) 0 else kotlin.math.ceil(sys.bottom / density).toInt()
            bridge.updateSafeInsets(topDp, bottomDp)
            insets
        }
    }

    private fun installBackDispatcher() {
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    webView.evaluateJavascript(
                        "(function(){return window.__clowderAndroidBack ? window.__clowderAndroidBack() : false;})()",
                    ) { result ->
                        if (result == "true") return@evaluateJavascript
                        if (RelayKeepAliveService.isEnabled(this@MainActivity)) {
                            moveTaskToBack(true)
                            return@evaluateJavascript
                        }
                        val now = System.currentTimeMillis()
                        if (now - lastBackPressAt < 2000L) {
                            finish()
                        } else {
                            lastBackPressAt = now
                            Toast.makeText(this@MainActivity, R.string.press_back_again, Toast.LENGTH_SHORT).show()
                        }
                    }
                }
            },
        )
    }

    private fun handleIncomingIntent(incoming: Intent?) {
        if (incoming == null) return

        val notifyTopicId = incoming.getStringExtra(NotificationHelper.EXTRA_NOTIFY_TOPIC_ID)
        val notifyHostId = incoming.getStringExtra(NotificationHelper.EXTRA_NOTIFY_HOST_ID)
        if (!notifyTopicId.isNullOrBlank()) {
            val ev = JSONObject()
                .put("type", "notification_click")
                .put("topicId", notifyTopicId)
            if (!notifyHostId.isNullOrBlank()) ev.put("hostId", notifyHostId)
            bridge.emitEvent(ev.toString())
            incoming.removeExtra(NotificationHelper.EXTRA_NOTIFY_TOPIC_ID)
            incoming.removeExtra(NotificationHelper.EXTRA_NOTIFY_HOST_ID)
            return
        }

        val action = incoming.action
        if (action == Intent.ACTION_SEND || action == Intent.ACTION_SEND_MULTIPLE) {
            val copy = Intent(incoming)
            shareExecutor.execute {
                shareInbox.extractShareEventJson(copy)?.let { bridge.emitEvent(it) }
            }
            return
        }

        if (action == Intent.ACTION_VIEW) {
            val rawUrl = incoming.dataString?.trim().orEmpty()
            if (rawUrl.contains("#pair=") || rawUrl.contains("pair=")) {
                val ev = JSONObject().put("type", "pair_link").put("url", rawUrl).toString()
                bridge.emitEvent(ev)
            }
        }
    }

    private fun registerNetworkObserver() {
        val cm = getSystemService(ConnectivityManager::class.java) ?: return
        runCatching {
            cm.registerDefaultNetworkCallback(networkCallback)
            networkCallbackRegistered = true
        }
    }

    private fun unregisterNetworkObserver() {
        if (!networkCallbackRegistered) return
        val cm = getSystemService(ConnectivityManager::class.java) ?: return
        runCatching { cm.unregisterNetworkCallback(networkCallback) }
        networkCallbackRegistered = false
    }

    private fun dispatchCurrentTransport(explicitCaps: NetworkCapabilities? = null) {
        val cm = getSystemService(ConnectivityManager::class.java) ?: return
        val caps = explicitCaps ?: cm.activeNetwork?.let { cm.getNetworkCapabilities(it) }
        val transport = when {
            caps == null -> "none"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            else -> "none"
        }
        if (transport == lastTransport) return
        val hadPrev = lastTransport != null
        lastTransport = transport
        if (!hadPrev) return
        bridge.emitEvent(JSONObject().put("type", "network_changed").put("transport", transport).toString())
    }

    override fun onSetSystemBars(bgColorHex: String, isDark: Boolean) {
        val parsed = runCatching { Color.parseColor(bgColorHex) }.getOrNull() ?: return
        rootContainer.setBackgroundColor(parsed)
        val ctrl = WindowInsetsControllerCompat(window, window.decorView)
        ctrl.isAppearanceLightStatusBars = !isDark
        ctrl.isAppearanceLightNavigationBars = !isDark
    }

    override fun onOpenQrScanner() {
        qrLauncher.launch(Intent(this, QrScannerActivity::class.java))
    }

    override fun onSetKeepAliveEnabled(enabled: Boolean) {
        if (!enabled) {
            pendingEnableKeepAlive = false
            RelayKeepAliveService.stop(this)
            syncKeepAlive()
            return
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            !NotificationHelper.isPermissionGranted(this)
        ) {
            pendingEnableKeepAlive = true
            notifPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            return
        }
        RelayKeepAliveService.start(this)
        syncKeepAlive()
    }

    override fun onRequestNotificationPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            !NotificationHelper.isPermissionGranted(this)
        ) {
            notifPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            return
        }
        val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
        }
        runCatching { startActivity(intent) }
    }

    override fun onOpenBatterySettings() {
        val intent = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
        runCatching { startActivity(intent) }.onFailure {
            val fallback = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                data = Uri.fromParts("package", packageName, null)
            }
            runCatching { startActivity(fallback) }
        }
    }

    override fun onClearPendingUpdateInstall() {
        pendingInstallApk = null
    }

    override fun onInstallUpdateApk(apkFile: File) {
        if (isFinishing || isDestroyed) return
        if (!apkFile.isFile) {
            pendingInstallApk = null
            bridge.markUpdateInstallFailed("Update package missing")
            return
        }
        val verifyErr = verifyArchiveIdentity(apkFile)
        if (verifyErr != null) {
            pendingInstallApk = null
            apkFile.delete()
            bridge.markUpdateInstallFailed(verifyErr)
            return
        }
        if (!lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
            pendingInstallApk = apkFile
            return
        }
        if (!packageManager.canRequestPackageInstalls()) {
            pendingInstallApk = apkFile
            bridge.markUpdateAwaitingPermission()
            val intent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:$packageName"),
            )
            runCatching { startActivity(intent) }.onFailure {
                pendingInstallApk = null
                bridge.markUpdateInstallFailed("Could not open install permission settings")
            }
            return
        }
        launchApkInstaller(apkFile)
    }

    private fun resumePendingApkInstall() {
        val file = pendingInstallApk ?: return
        if (!file.isFile) {
            pendingInstallApk = null
            bridge.markUpdateInstallFailed("Update package missing")
            return
        }
        if (packageManager.canRequestPackageInstalls()) {
            pendingInstallApk = null
            val verifyErr = verifyArchiveIdentity(file)
            if (verifyErr != null) {
                file.delete()
                bridge.markUpdateInstallFailed(verifyErr)
                return
            }
            launchApkInstaller(file)
        }
    }

    private fun verifyArchiveIdentity(apkFile: File): String? {
        val archive = readPackageArchiveInfo(apkFile.absolutePath)
            ?: return "Invalid APK package"
        if (archive.packageName != packageName) {
            return "APK package ID mismatch"
        }
        val installed = readInstalledPackageInfo() ?: return null
        val archiveSigners = extractSignerDigests(archive)
        val installedSigners = extractSignerDigests(installed)
        if (archiveSigners.isEmpty() || installedSigners.isEmpty()) {
            return "Unable to verify APK signing certificate"
        }
        if (archiveSigners.intersect(installedSigners).isEmpty()) {
            return "APK signing certificate does not match installed app"
        }
        return null
    }

    @Suppress("DEPRECATION")
    private fun readPackageArchiveInfo(path: String): PackageInfo? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            packageManager.getPackageArchiveInfo(
                path,
                PackageManager.PackageInfoFlags.of(PackageManager.GET_SIGNING_CERTIFICATES.toLong()),
            )
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            packageManager.getPackageArchiveInfo(path, PackageManager.GET_SIGNING_CERTIFICATES)
        } else {
            packageManager.getPackageArchiveInfo(path, PackageManager.GET_SIGNATURES)
        }

    @Suppress("DEPRECATION")
    private fun readInstalledPackageInfo(): PackageInfo? = runCatching {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            packageManager.getPackageInfo(
                packageName,
                PackageManager.PackageInfoFlags.of(PackageManager.GET_SIGNING_CERTIFICATES.toLong()),
            )
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            packageManager.getPackageInfo(packageName, PackageManager.GET_SIGNING_CERTIFICATES)
        } else {
            packageManager.getPackageInfo(packageName, PackageManager.GET_SIGNATURES)
        }
    }.getOrNull()

    @Suppress("DEPRECATION")
    private fun extractSignerDigests(info: PackageInfo): Set<String> {
        val rawSigs = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            info.signingInfo?.let { si ->
                if (si.hasMultipleSigners()) si.apkContentsSigners else si.signingCertificateHistory
            }
        } else {
            info.signatures
        } ?: return emptySet()
        val digest = MessageDigest.getInstance("SHA-256")
        return rawSigs.map { sig ->
            digest.reset()
            digest.digest(sig.toByteArray()).joinToString("") { "%02x".format(it) }
        }.toSet()
    }

    private fun launchApkInstaller(apkFile: File) {
        runCatching {
            val uri = FileProvider.getUriForFile(this, "$packageName.camera", apkFile)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            startActivity(intent)
            bridge.markUpdateInstallLaunched()
        }.onFailure { err ->
            bridge.markUpdateInstallFailed(err.message ?: "Failed to launch installer")
        }
    }
}
