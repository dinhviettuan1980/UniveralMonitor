#!/usr/bin/env bash
# Builds the BirdMonitor Android app into android/dist: BirdMonitor.apk and
# version.json. Needs the Android SDK and JDK 17. Signed with
# ~/.android/birdmonitor-release.jks (created on first build, outside the repo):
# later APKs must use the same key to install over it, so keep that file.
#
#   android/build.sh                          build only
#   android/build.sh pc1@103.163.216.32       build, then publish to the server
set -euo pipefail
cd "$(dirname "$0")"
SDK="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
JDK17="${JAVA17_HOME:-$(/usr/libexec/java_home -v 17)}"
JKS="$HOME/.android/birdmonitor-release.jks"
PROPS="$HOME/.android/birdmonitor-release.properties"
if [ ! -f "$PROPS" ]; then
  PW=$(openssl rand -hex 16)
  "$JDK17/bin/keytool" -genkeypair -keystore "$JKS" -storepass "$PW" -keypass "$PW" \
    -alias birdmonitor -keyalg RSA -keysize 3072 -validity 36500 -dname "CN=BirdMonitor Android" >/dev/null 2>&1
  (umask 077; printf 'storeFile=%s\nstorePassword=%s\nkeyAlias=birdmonitor\nkeyPassword=%s\n' "$JKS" "$PW" "$PW" > "$PROPS")
fi
printf 'sdk.dir=%s\n' "$SDK" > local.properties
JAVA_HOME="$JDK17" ./gradlew -q --console=plain assembleRelease
mkdir -p dist
cp app/build/outputs/apk/release/app-release.apk dist/BirdMonitor.apk
CODE=$(sed -n 's/^ *versionCode = \(.*\)/\1/p' app/build.gradle.kts)
NAME=$(sed -n 's/^ *versionName = "\(.*\)"/\1/p' app/build.gradle.kts)
printf '{"versionCode":%s,"versionName":"%s"}\n' "$CODE" "$NAME" > dist/version.json
echo "Built BirdMonitor.apk $NAME ($CODE)"
if [ -n "${1:-}" ]; then
  # version.json last: phones only see a new version once its APK is in place.
  ssh "$1" 'mkdir -p /home/pc1/birdmonitor/data/android'
  rsync -az dist/BirdMonitor.apk "$1:/home/pc1/birdmonitor/data/android/"
  rsync -az dist/version.json "$1:/home/pc1/birdmonitor/data/android/"
  echo "Published to $1"
fi
