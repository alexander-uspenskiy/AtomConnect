import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Firebase push needs app/google-services.json (Firebase console > Project settings > Your apps > Android).
// Without the file the app still builds and works, just without ringing when closed.
if (file("google-services.json").exists()) apply(plugin = "com.google.gms.google-services")

android {
    namespace = "app.atomconnect.client"
    compileSdk = 35
    defaultConfig {
        applicationId = "app.atomconnect.client"
        minSdk = 26
        targetSdk = 35
        versionCode = 10
        versionName = "0.6.1"
        // Default client URL; users can change it in the app (Server settings)
        buildConfigField("String", "DEFAULT_URL", "\"https://atomconnect-client.atomhealth.workers.dev\"")
    }
    buildFeatures { buildConfig = true }
    // Release signing: android/keystore.properties (gitignored: storeFile, storePassword, keyAlias, keyPassword)
    // or the ATOM_KEYSTORE / ATOM_KEYSTORE_PASS / ATOM_KEY_ALIAS / ATOM_KEY_PASS environment variables.
    val ks = Properties().apply {
        val f = rootProject.file("keystore.properties")
        if (f.exists()) f.inputStream().use { load(it) }
    }
    fun cfg(prop: String, env: String): String? = ks.getProperty(prop) ?: System.getenv(env)
    val releaseKeystore = cfg("storeFile", "ATOM_KEYSTORE")
    signingConfigs {
        if (releaseKeystore != null) create("release") {
            storeFile = file(releaseKeystore)
            storePassword = cfg("storePassword", "ATOM_KEYSTORE_PASS")
            keyAlias = cfg("keyAlias", "ATOM_KEY_ALIAS")
            keyPassword = cfg("keyPassword", "ATOM_KEY_PASS")
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = false // WebView JS bridge and no shrink rules yet
            if (releaseKeystore != null) signingConfig = signingConfigs.getByName("release")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation(platform("com.google.firebase:firebase-bom:33.7.0"))
    implementation("com.google.firebase:firebase-messaging")
}
