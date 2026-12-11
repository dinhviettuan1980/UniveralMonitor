plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "vn.tuandv.uni"
    compileSdk = 34

    defaultConfig {
        applicationId = "vn.tuandv.uni"
        minSdk = 26 // Android 8+: adaptive icon, không cần ảnh PNG dự phòng
        targetSdk = 34
        versionCode = 1
        versionName = "1.0.0"
    }

    buildTypes {
        // Cài tay từ trang tải (không qua Play) — ký bằng debug key của chiếc Mac build,
        // giống Tra Số VN. Bản sau phải build trên cùng máy thì mới cài đè được.
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}
