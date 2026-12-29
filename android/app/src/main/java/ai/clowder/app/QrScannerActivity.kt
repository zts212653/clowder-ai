package ai.clowder.app

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.util.Size
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.GlobalHistogramBinarizer
import com.google.zxing.common.HybridBinarizer
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

internal fun createQrReader(): MultiFormatReader = MultiFormatReader().apply {
    setHints(
        mapOf(
            DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
            DecodeHintType.TRY_HARDER to true,
        ),
    )
}

internal fun decodeQrLuma(
    reader: MultiFormatReader,
    bytes: ByteArray,
    rowStride: Int,
    width: Int,
    height: Int,
): String? {
    if (width <= 0 || height <= 0 || rowStride < width || bytes.size < rowStride * (height - 1) + width) {
        return null
    }
    val source = PlanarYUVLuminanceSource(bytes, rowStride, height, 0, 0, width, height, false)
    for (bitmap in listOf(BinaryBitmap(HybridBinarizer(source)), BinaryBitmap(GlobalHistogramBinarizer(source)))) {
        val text = runCatching { reader.decodeWithState(bitmap) }.getOrNull()?.text?.trim()
        reader.reset()
        if (!text.isNullOrEmpty()) return text
    }
    return null
}

/**
 * Lightweight, 100% offline QR scanner built on CameraX + ZXing core.
 * Zero Google Play Services dependency so it works reliably on all Android devices.
 */
class QrScannerActivity : AppCompatActivity() {
    companion object {
        const val EXTRA_QR_VALUE = "qr_value"
        const val EXTRA_QR_ERROR = "qr_error"
    }

    private lateinit var previewView: PreviewView
    private lateinit var analyzerExecutor: ExecutorService
    private val finished = AtomicBoolean(false)
    private var camera: Camera? = null
    private var torchEnabled = false
    private val reader = createQrReader()

    private val cameraPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            if (granted) {
                startCamera()
            } else {
                setResult(
                    RESULT_CANCELED,
                    Intent().putExtra(EXTRA_QR_ERROR, "未授予相机权限，请允许相机访问或粘贴配对链接。"),
                )
                finish()
            }
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        analyzerExecutor = Executors.newSingleThreadExecutor()
        setContentView(buildScannerLayout())

        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED
        ) {
            startCamera()
        } else {
            cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
        }
    }

    override fun onDestroy() {
        super.onDestroy()
        analyzerExecutor.shutdownNow()
    }

    private fun buildScannerLayout(): View {
        val root = FrameLayout(this).apply { setBackgroundColor(Color.BLACK) }
        previewView = PreviewView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
            scaleType = PreviewView.ScaleType.FILL_CENTER
        }
        root.addView(previewView)

        val density = resources.displayMetrics.density
        val boxSize = (248 * density).toInt()
        val reticle = View(this).apply {
            background = GradientDrawable().apply {
                setColor(Color.TRANSPARENT)
                setStroke((2.5f * density).toInt(), Color.parseColor("#E6FFFFFF"))
                cornerRadius = 18f * density
            }
            layoutParams = FrameLayout.LayoutParams(boxSize, boxSize, Gravity.CENTER)
        }
        root.addView(reticle)

        val hint = TextView(this).apply {
            text = getString(R.string.scanner_hint)
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            gravity = Gravity.CENTER
            setPadding((20 * density).toInt(), (10 * density).toInt(), (20 * density).toInt(), (10 * density).toInt())
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#88000000"))
                cornerRadius = 999f
            }
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.CENTER_HORIZONTAL or Gravity.BOTTOM,
            ).apply {
                bottomMargin = (96 * density).toInt()
            }
        }
        root.addView(hint)

        val topBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.TOP,
            )
            val pad = (16 * density).toInt()
            setPadding(pad, pad, pad, pad)
        }

        val closeBtn = pillButton(getString(R.string.scanner_close)) {
            setResult(RESULT_CANCELED)
            finish()
        }
        val spacer = View(this).apply {
            layoutParams = LinearLayout.LayoutParams(0, 1, 1f)
        }
        val torchBtn = pillButton(getString(R.string.scanner_torch)) {
            torchEnabled = !torchEnabled
            camera?.cameraControl?.enableTorch(torchEnabled)
        }
        topBar.addView(closeBtn)
        topBar.addView(spacer)
        topBar.addView(torchBtn)
        root.addView(topBar)

        ViewCompat.setOnApplyWindowInsetsListener(topBar) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.statusBars() or WindowInsetsCompat.Type.displayCutout())
            val pad = (16 * density).toInt()
            v.setPadding(pad, bars.top + pad, pad, pad)
            insets
        }
        return root
    }

    private fun pillButton(label: String, onClick: () -> Unit): TextView {
        val density = resources.displayMetrics.density
        return TextView(this).apply {
            text = label
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            val h = (14 * density).toInt()
            val v = (8 * density).toInt()
            setPadding(h, v, h, v)
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#88000000"))
                cornerRadius = 999f
            }
            setOnClickListener { onClick() }
        }
    }

    private fun startCamera() {
        val future = ProcessCameraProvider.getInstance(this)
        future.addListener(
            {
                val provider = runCatching { future.get() }.getOrNull() ?: return@addListener
                val preview = Preview.Builder().build().also {
                    it.surfaceProvider = previewView.surfaceProvider
                }
                val analysis = ImageAnalysis.Builder()
                    .setResolutionSelector(
                        ResolutionSelector.Builder()
                            .setResolutionStrategy(
                                ResolutionStrategy(
                                    Size(1280, 720),
                                    ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER,
                                ),
                            )
                            .build(),
                    )
                    .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                    .build()
                    .also {
                        it.setAnalyzer(analyzerExecutor) { proxy -> analyzeFrame(proxy) }
                    }
                runCatching {
                    provider.unbindAll()
                    camera = provider.bindToLifecycle(
                        this,
                        CameraSelector.DEFAULT_BACK_CAMERA,
                        preview,
                        analysis,
                    )
                }.onFailure { err ->
                    setResult(
                        RESULT_CANCELED,
                        Intent().putExtra(EXTRA_QR_ERROR, err.message ?: "无法启动相机"),
                    )
                    finish()
                }
            },
            ContextCompat.getMainExecutor(this),
        )
    }

    private fun analyzeFrame(proxy: ImageProxy) {
        try {
            if (finished.get()) return
            val yPlane = proxy.planes.firstOrNull() ?: return
            val buffer = yPlane.buffer
            val bytes = ByteArray(buffer.remaining())
            buffer.get(bytes)
            val rowStride = yPlane.rowStride
            val width = proxy.width.coerceAtMost(rowStride)
            val height = proxy.height
            val text = decodeQrLuma(reader, bytes, rowStride, width, height)
            if (!text.isNullOrEmpty() && finished.compareAndSet(false, true)) {
                runOnUiThread {
                    setResult(RESULT_OK, Intent().putExtra(EXTRA_QR_VALUE, text))
                    finish()
                }
            }
        } finally {
            proxy.close()
        }
    }
}
