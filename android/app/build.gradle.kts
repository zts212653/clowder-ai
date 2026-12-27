plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

fun readClowderVersion(): String {
    val pkg = rootProject.file("../web/package.json")
    if (pkg.exists()) {
        val m = Regex("\"version\"\\s*:\\s*\"([^\"]+)\"").find(pkg.readText())
        if (m != null) return m.groupValues[1]
    }
    return "2.1.2"
}

fun computeVersionCode(ver: String): Int {
    val parts = ver.substringBefore("-").split(".").mapNotNull { it.toIntOrNull() }
    val major = parts.getOrElse(0) { 2 }
    val minor = parts.getOrElse(1) { 0 }
    val patch = parts.getOrElse(2) { 0 }
    return major * 10000 + minor * 100 + patch
}

val appVersionName = (findProperty("clowderVersionName") as String?) ?: readClowderVersion()
val appVersionCode = (findProperty("clowderVersionCode") as String?)?.toIntOrNull()
    ?: computeVersionCode(appVersionName)

android {
    namespace = "ai.clowder.app"
    compileSdk = 35

    defaultConfig {
        applicationId = "ai.clowder.app"
        minSdk = 26
        targetSdk = 35
        versionCode = appVersionCode
        versionName = appVersionName
    }

    signingConfigs {
        val ksPath = System.getenv("CLOWDER_ANDROID_KEYSTORE")
        if (!ksPath.isNullOrBlank() && file(ksPath).exists()) {
            create("release") {
                storeFile = file(ksPath)
                storePassword = System.getenv("CLOWDER_ANDROID_KEYSTORE_PASSWORD") ?: ""
                keyAlias = System.getenv("CLOWDER_ANDROID_KEY_ALIAS") ?: ""
                keyPassword = System.getenv("CLOWDER_ANDROID_KEY_PASSWORD") ?: ""
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            val relSigning = signingConfigs.findByName("release")
            signingConfig = relSigning ?: signingConfigs.getByName("debug")
        }
        debug {
            applicationIdSuffix = ""
            isDebuggable = true
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        buildConfig = true
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("androidx.browser:browser:1.8.0")

    val cameraxVersion = "1.4.1"
    implementation("androidx.camera:camera-core:$cameraxVersion")
    implementation("androidx.camera:camera-camera2:$cameraxVersion")
    implementation("androidx.camera:camera-lifecycle:$cameraxVersion")
    implementation("androidx.camera:camera-view:$cameraxVersion")
    implementation("com.google.zxing:core:3.5.3")
    testImplementation("junit:junit:4.13.2")
}
