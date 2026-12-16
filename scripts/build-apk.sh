#!/usr/bin/env bash
# Builds an installable NEO APK. Used identically by the GitHub Actions workflow and by a local machine.
# Needs: Node >= 22.18, JDK 17, Android SDK (ANDROID_HOME set). Everything else is downloaded for free.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "==> install dependencies"
npm install --no-audit --no-fund --legacy-peer-deps

echo "==> align package versions with the installed Expo SDK"
npx --yes expo install --fix

echo "==> run the engine tests (the build stops if any fail)"
npm test
npm run typecheck

echo "==> generate the native Android project"
rm -rf android
npx --yes expo prebuild --platform android --no-install

echo "==> build the APK (arm64 only: Samsung A52 and nearly all current phones)"
cd android
./gradlew assembleRelease --no-daemon -PreactNativeArchitectures=arm64-v8a -Dorg.gradle.jvmargs="-Xmx4g -XX:MaxMetaspaceSize=1g"
cd ..

mkdir -p dist
APK=$(find android/app/build/outputs/apk/release -name '*.apk' | head -n 1)
cp "$APK" dist/NEO.apk
echo "==> done: dist/NEO.apk ($(du -h dist/NEO.apk | cut -f1))"
