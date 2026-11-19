import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val keystorePropertiesFile = rootProject.file("keystore.properties")
val keystoreProperties = Properties().apply {
    if (keystorePropertiesFile.exists()) {
        keystorePropertiesFile.inputStream().use { load(it) }
    }
}

android {
    namespace = "com.errorrtube.firetv"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.errorrtube.firetv"
        minSdk = 21
        targetSdk = 34
        versionCode = 5
        versionName = "1.3.1-firetv"

        ndk {
            abiFilters += listOf("armeabi-v7a", "arm64-v8a", "x86", "x86_64")
        }
    }

    signingConfigs {
        if (keystorePropertiesFile.exists()) {
            create("release") {
                val storePath = keystoreProperties.getProperty("storeFile") ?: "errorrtube-release.jks"
                val rawFile = File(storePath)
                storeFile = if (rawFile.isAbsolute) rawFile else rootProject.file(storePath)
                storePassword = keystoreProperties.getProperty("storePassword")
                keyAlias = keystoreProperties.getProperty("keyAlias")
                keyPassword = keystoreProperties.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        release {
            signingConfig = if (keystorePropertiesFile.exists()) signingConfigs.getByName("release") else null
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
        debug {
            applicationIdSuffix = ""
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
        viewBinding = true
        buildConfig = true
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.core:core-splashscreen:1.0.1")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")
    implementation("androidx.browser:browser:1.8.0")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
}

// Automatically sync the SIGNED RELEASE APK to fire-tv-app/dist/errorrtube-firetv.apk
// This task only runs after assembleRelease and fails fast if release signing
// is not configured, so a debug or unsigned APK is never published.
tasks.register("copyFireTvApkToDist") {
    dependsOn("assembleRelease")

    val distDir = rootProject.file("dist")
    val releaseApkDir = layout.buildDirectory.dir("outputs/apk/release")

    doLast {
        if (!keystorePropertiesFile.exists()) {
            throw GradleException(
                "Release signing not configured. " +
                "Create fire-tv-app/keystore.properties with storeFile, storePassword, keyAlias, keyPassword."
            )
        }

        val releaseDir = releaseApkDir.get().asFile
        // Find the signed release APK — Gradle names it app-release.apk when
        // a signingConfig is set, but never app-release-unsigned.apk.
        val signedApk = releaseDir.listFiles()?.firstOrNull { file ->
            file.name.endsWith(".apk") &&
            !file.name.contains("unsigned") &&
            !file.name.contains("debug")
        } ?: throw GradleException(
            "Signed release APK not found in ${releaseDir.absolutePath}. " +
            "Verify that keystore.properties is correct and assembleRelease succeeded."
        )

        distDir.mkdirs()
        val target = File(distDir, "errorrtube-firetv.apk")
        signedApk.copyTo(target, overwrite = true)
        logger.lifecycle("[copyFireTvApkToDist] Copied signed release APK: ${signedApk.name} → ${target.absolutePath}")

        // Write version.json alongside the APK so the server has authoritative metadata.
        val versionJson = File(distDir, "version.json")
        val versionCode = android.defaultConfig.versionCode ?: 5
        val versionName = android.defaultConfig.versionName ?: "1.3.1-firetv"
        versionJson.writeText(
            """
            {
              "versionCode": $versionCode,
              "versionName": "$versionName",
              "minVersionCode": 1,
              "required": false,
              "releaseNotes": "• Fixed Cloudflare Access redirects being misread as a foreign server\n• Prevented stale server checks from replacing a newer connection\n• Refused updates without a SHA-256 checksum or verifiable signing certificate\n• Fixed update progress and install-permission states in the TV settings UI"
            }
            """.trimIndent()
        )
        logger.lifecycle("[copyFireTvApkToDist] Wrote version.json (versionCode=$versionCode, versionName=$versionName)")
    }
}

afterEvaluate {
    tasks.findByName("assembleRelease")?.finalizedBy("copyFireTvApkToDist")
}
