# so16k

[![CI](https://github.com/usama7365/so16k/actions/workflows/ci.yml/badge.svg)](https://github.com/usama7365/so16k/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/so16k)](https://www.npmjs.com/package/so16k)
![No dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
[![MIT](https://img.shields.io/badge/license-MIT-lightgrey)](https://github.com/usama7365/so16k/blob/main/LICENSE)

**Google Play says your app does not support 16 KB page sizes. Which dependency is to blame?**

so16k checks every native library in an APK, AAB, AAR or `node_modules`, and names the npm package
or Gradle module that ships each bad one.

![Terminal: npx so16k app-release.apk --blame node_modules reports that react-native-old-codec@2.1.0 ships libcodec.so with 4 KB alignment](https://raw.githubusercontent.com/usama7365/so16k/main/docs/demo.gif)

(`react-native-old-codec` is a made-up package used for this example.)

## The problem

[Google's documentation](https://developer.android.com/guide/practices/page-sizes) says apps that
target Android 15 or higher must support 16 KB pages on 64-bit devices, and that **from February 1,
2027 you cannot release updates that do not**. (Checked December 2026.)

Your own code is rarely the problem. The bad `.so` usually comes from a dependency of a dependency,
and Play Console gives you a file name, not a package. There are hundreds of GitHub
issues about this, for example [media-kit/media-kit#1189](https://github.com/media-kit/media-kit/issues/1189),
[alphacep/vosk-api#1752](https://github.com/alphacep/vosk-api/issues/1752) and [tensorflow/flutter-tflite#287](https://github.com/tensorflow/flutter-tflite/issues/287).

Google's `check_elf_alignment.sh` needs a Unix shell. so16k runs the same on Windows, macOS and
Linux, without the Android SDK or NDK.

## Install

Nothing to install:

```sh
npx so16k app-release.apk
```

It needs Node.js 20 or newer and has no dependencies.

## Use

```sh
# The built app, naming the package behind each bad library
npx so16k app-release.aab --blame node_modules --blame "$HOME/.gradle/caches"

# Before building: everything your React Native dependencies ship
npx so16k node_modules

# One library or archive
npx so16k libfoo.so some-sdk.aar
```

| Option | Meaning |
| --- | --- |
| `--blame DIR` | search `DIR` for the package that ships each bad library (repeatable): `node_modules`, Gradle's cache, or a Maven repository such as `~/.m2/repository` |
| `--all` | list compatible libraries too |
| `--json` | machine-readable output |

Exit codes: `0` compatible, `1` incompatible libraries found, `2` nothing to check.

### In CI

A dependency update can bring a 4 KB library back. Add this step after your release build, and the
job fails with the name of the package that did it. For GitHub Actions, in a React Native project:

```yaml
- name: Check 16 KB page size support
  run: >
    npx -y so16k android/app/build/outputs/bundle/release/app-release.aab
    --blame node_modules --blame "$HOME/.gradle/caches"
```

Run it in the same job as the build, so that Gradle's cache is still there to search. In an Android
project without React Native, leave out `--blame node_modules` and start the path at `app/`.

## What it checks

| Check | Result |
| --- | --- |
| Every `LOAD` segment of a 64-bit library is aligned to 16 KB or more | FAIL |
| Libraries stored uncompressed in an APK start on a 16 KB boundary | FAIL |
| `RELRO` ends on a 16 KB boundary when writable data follows it | WARN |
| 32-bit libraries | skipped, they are not affected |

### Fixing what it finds

- **A dependency is listed:** update it. If no fixed version exists, open an issue there with the
  so16k output.
- **"compiled by your build from the package's sources":** the package ships no `.so`, only sources
  and a `CMakeLists.txt`. Update it, or build your app with NDK r28+.
- **Your own library:** build with NDK r28+, or pass `-Wl,-z,max-page-size=16384` to the linker.
- **"not 16 KB aligned inside the APK":** use Android Gradle Plugin 8.5.1 or newer.

## Limits

- `--blame` matches libraries by file name and ABI, so two packages shipping the same file name are
  both listed. If no file matches, it looks for the name in each package's CMake files.
- `--blame` names the package that ships a library, not the dependency that pulled it in. For that, run
  `./gradlew :app:dependencyInsight --configuration releaseRuntimeClasspath --dependency <module>`.
- It cannot see code that assumes 4 KB pages at run time (a hard-coded `4096` passed to `mmap`).
  Test on a 16 KB emulator image too.
- For an AAB, zip alignment is not checked, because bundletool decides it when building the APKs.

## Similar tools

[Android-16-kb-Alignment-Checker](https://github.com/meemanali/Android-16-kb-Alignment-Checker) and
[Android-16KB-Compliance-Checker](https://github.com/mrdeephang/Android-16KB-Compliance-Checker)
are shell scripts that check alignment. so16k adds package attribution, archives inside archives,
RELRO, and Windows support.

## Development

```sh
npm test
```

Bug reports with a small reproducing file are very welcome.

## License

[MIT](https://github.com/usama7365/so16k/blob/main/LICENSE)
