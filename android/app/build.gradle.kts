plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "app.atomconnect.client"
    compileSdk = 35
    defaultConfig {
        applicationId = "app.atomconnect.client"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
        // Default client URL; users can change it in the app (Server settings)
        buildConfigField("String", "DEFAULT_URL", "\"https://atomconnect-client.atomhealth.workers.dev\"")
    }
    buildFeatures { buildConfig = true }
    // Optional release signing: set ATOM_KEYSTORE, ATOM_KEYSTORE_PASS, ATOM_KEY_ALIAS, ATOM_KEY_PASS
    signingConfigs {
        create("release") {
            val ks = System.getenv("ATOM_KEYSTORE")
            if (ks != null) {
                storeFile = file(ks)
                storePassword = System.getenv("ATOM_KEYSTORE_PASS")
                keyAlias = System.getenv("ATOM_KEY_ALIAS")
                keyPassword = System.getenv("ATOM_KEY_PASS")
            }
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = false
            if (System.getenv("ATOM_KEYSTORE") != null) signingConfig = signingConfigs.getByName("release")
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
}
