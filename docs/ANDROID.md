# Android app: build, sign, release

Native Kotlin shell (`android/`) around the hosted web client. Package `app.atomconnect.client`, min SDK 26, target 35.

## Build

```bash
cd android
export JAVA_HOME=/opt/homebrew/opt/openjdk@17 ANDROID_HOME=/opt/homebrew/share/android-commandlinetools
./gradlew assembleDebug        # app/build/outputs/apk/debug/app-debug.apk (debug-signed, for quick tests)
./gradlew assembleRelease      # signed APK for sideloading
./gradlew bundleRelease        # signed AAB, the format Google Play wants
```
Copy outputs to `android/dist/` (gitignored). Bump `versionCode` (integer, must increase for every upload or update) and `versionName` in `app/build.gradle.kts` for each release.

## Release signing

- Keystore: `~/.android-keys/atomconnect-release.jks` (RSA 4096, alias `atomconnect`, valid ~27 years). Credentials are in `android/keystore.properties` (gitignored) with a copy at `~/.android-keys/keystore.properties.bak`.
- **Back these two files up somewhere safe (password manager or encrypted drive).** Every update must be signed with the same key. If it is lost, existing installs cannot be updated, and Google Play can only recover it if you enrolled in Play App Signing (do that when you first upload; then this key becomes the "upload key", which Google can reset).
- Certificate SHA-256: `C4:DA:14:4D:63:69:6A:ED:A7:2B:DC:7C:F0:47:49:CD:D8:B4:51:F5:84:4C:5D:87:B0:43:1B:51:64:8E:37:9C`
- CI or another machine can use environment variables instead of the properties file: `ATOM_KEYSTORE`, `ATOM_KEYSTORE_PASS`, `ATOM_KEY_ALIAS`, `ATOM_KEY_PASS`.
- Verify a build: `$ANDROID_HOME/build-tools/35.0.0/apksigner verify --verbose --print-certs app-release.apk`.

## Calls in the background (foreground service)

While a call is active the web client calls `AtomAndroid.callState(true)` (from `setUi()` in `index.html`, client 0.9.28+). `MainActivity.Bridge` then starts `CallService`, a foreground service of type microphone and camera with an ongoing "Call in progress" notification and a partial wake lock (4 h cap). This stops Android 14+ from cutting the microphone when the user leaves the app. `callState(false)` (call ended), closing the app, or swiping it away stops the service. On Android 13+ the app asks for notification permission at the first call; the service still runs if it is declined, only its notification is hidden. The service declares only the types whose runtime permission is granted (Android 14 refuses the others).

## Distribution

- **Sideload:** send `AtomConnect-<version>.apk`; users enable "install unknown apps" for their browser or file manager. The same signing key lets later versions install over earlier ones.
- **Google Play:** $25 one-time developer account, upload the `.aab`, enrol in Play App Signing. New personal accounts must run a closed test with 12 testers for 14 days before production. Play also needs a privacy policy URL, the data-safety form, and in-app account deletion (not built yet: `DELETE /me`, see `docs/IOS-HANDOFF.md` section 7).

## Not done yet

- Ringing when the app is closed (FCM): code done (0.3.0), needs your Firebase project: see `docs/PUSH-SETUP.md`.
- Not yet tested on a physical device or emulator (permissions prompts, file saving, the foreground service on Android 14+).
- Placeholder icon, no R8 shrinking, no picture-in-picture on leaving the app.

## Xiaomi / MIUI: ringing over the lock screen

MIUI has its own permissions on top of Android's, and they are **off by default for a freshly installed app**. Without them a push still arrives and the notification is posted, but the full-screen call screen cannot wake the phone or show above the lock screen. Turn these on once per phone:

Settings > Apps > Manage apps > AtomConnect > Other permissions:
- Show on Lock screen
- Display pop-up windows while running in the background

Also set Autostart on and Battery saver to "No restrictions". Reinstalling the app resets these. For development over USB: `adb shell appops set app.atomconnect.client 10020 allow` and `... 10021 allow` (run after the first launch).

## Direct download link

The signed APK is served by the client Worker: https://atomconnect-client.atomhealth.workers.dev/download/ (page) and `/download/AtomConnect.apk` (file). To publish a new release: copy `android/dist/AtomConnect-<version>.apk` to `client/public/download/AtomConnect.apk` (the .apk is gitignored), then run `scripts/deploy-client.sh`. It writes the version, size and SHA-256 into the download page and `releases.json`, then deploys.

## Updates on installed phones

The web page compares the installed app with `releases.json` and shows an Update button when the published APK is newer. From 0.6.0 the app downloads it, checks the SHA-256 and runs the system installer (`Updater.kt`): the first time Android asks to allow installs from AtomConnect and to confirm; later updates can install without asking (Android 12+). Older versions are sent to the download page in the browser (through `docs/get-android.html` on GitHub Pages). The update must be signed with the same key and have a higher `versionCode`. A Google Play build must drop `Updater.kt` and its two install permissions.
