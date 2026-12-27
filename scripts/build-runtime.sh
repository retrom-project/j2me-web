#!/usr/bin/env bash
set -euo pipefail

PROJECT_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
CACHE_ROOT="$PROJECT_ROOT/.cache/upstream"
OUTPUT_ROOT="$PROJECT_ROOT/public/runtime"
MINIJVM_REPOSITORY="${MINIJVM_REPOSITORY:-https://github.com/retrom-project/miniJVM.git}"
MINIJVM_COMMIT="${MINIJVM_COMMIT:-d4225dd17f27a0a1475aaf4db4de6cd6814bdba5}"
FREEJ2ME_REPOSITORY="${FREEJ2ME_REPOSITORY:-https://github.com/retrom-project/freej2meOnMinijvm.git}"
FREEJ2ME_COMMIT="${FREEJ2ME_COMMIT:-b21218731a57ae0a57df21f3c76a01c6486477f2}"
FREEJ2ME_PLUS_REPOSITORY="${FREEJ2ME_PLUS_REPOSITORY:-https://github.com/retrom-project/freej2me-plus.git}"
FREEJ2ME_PLUS_COMMIT="${FREEJ2ME_PLUS_COMMIT:-3bbee36b3942c08de65e9e3fe2795156aab0a41b}"
TINYSOUNDFONT_REPOSITORY="https://github.com/schellingb/TinySoundFont.git"
TINYSOUNDFONT_COMMIT="853a0a171759f1ddba0de1442133a75912bbeffa"
FFMPEG_REPOSITORY="https://github.com/FFmpeg/FFmpeg.git"
FFMPEG_COMMIT="db69d06eeeab4f46da15030a80d539efb4503ca8"
SOUNDFONT_URL="https://raw.githubusercontent.com/musescore/musescore-old/0c1f25dc3cdd2f9332118fa221a344eb8f6ee702/mscore/share/sound/TimGM6mb.sf2"
SOUNDFONT_SHA256="c5378b62028c920cb11e4803327983fee2f2cdff5dc89c708e39da417e51c854"
JDK_IMAGE="eclipse-temurin:8-jdk-jammy"
EMSCRIPTEN_IMAGE="emscripten/emsdk:3.1.46"

command -v docker >/dev/null || {
  echo "Docker is required to build the Java and WebAssembly runtimes." >&2
  exit 1
}

mkdir -p "$CACHE_ROOT" "$OUTPUT_ROOT"
# Project-authored deterministic data for the native I/O browser regression.
node -e 'const fs=require("node:fs");fs.writeFileSync(process.argv[1],Buffer.from(Array.from({length:65536},(_,i)=>i%251)))' "$PROJECT_ROOT/.cache/io-payload.bin"

ensure_cache() {
  local repository=$1
  local destination=$2
  local commit=$3

  if [[ ! -d "$destination/.git" ]]; then
    mkdir -p "$destination"
    git -C "$destination" init --quiet
    git -C "$destination" remote add origin "$repository"
  fi
  git -C "$destination" remote set-url origin "$repository"
  if ! git -C "$destination" cat-file -e "$commit^{commit}" 2>/dev/null; then
    git -C "$destination" fetch --depth 1 --no-tags origin "$commit"
  fi
  # Keep the fetched, pinned commit reachable so local cache clones include it
  # even when it is not the repository's default branch.
  git -C "$destination" update-ref refs/heads/j2me-web-build "$commit"
}

ensure_cache "$MINIJVM_REPOSITORY" "$CACHE_ROOT/miniJVM" "$MINIJVM_COMMIT"
ensure_cache "$FREEJ2ME_REPOSITORY" "$CACHE_ROOT/freej2meOnMinijvm" "$FREEJ2ME_COMMIT"
ensure_cache "$FREEJ2ME_PLUS_REPOSITORY" "$CACHE_ROOT/freej2me-plus" "$FREEJ2ME_PLUS_COMMIT"
ensure_cache "$TINYSOUNDFONT_REPOSITORY" "$CACHE_ROOT/TinySoundFont" "$TINYSOUNDFONT_COMMIT"
ensure_cache "$FFMPEG_REPOSITORY" "$CACHE_ROOT/FFmpeg" "$FFMPEG_COMMIT"

SOUNDFONT_CACHE="$CACHE_ROOT/TimGM6mb.sf2"
if [[ ! -f "$SOUNDFONT_CACHE" ]] || ! echo "$SOUNDFONT_SHA256  $SOUNDFONT_CACHE" | sha256sum --check --status; then
  command -v curl >/dev/null || {
    echo "curl is required to download the pinned General MIDI SoundFont." >&2
    exit 1
  }
  SOUNDFONT_DOWNLOAD="$SOUNDFONT_CACHE.download"
  curl --fail --location --silent --show-error "$SOUNDFONT_URL" --output "$SOUNDFONT_DOWNLOAD"
  echo "$SOUNDFONT_SHA256  $SOUNDFONT_DOWNLOAD" | sha256sum --check --status || {
    rm -f -- "$SOUNDFONT_DOWNLOAD"
    echo "The downloaded SoundFont checksum did not match." >&2
    exit 1
  }
  mv "$SOUNDFONT_DOWNLOAD" "$SOUNDFONT_CACHE"
fi

BUILD_ROOT=$(mktemp -d "$PROJECT_ROOT/.cache/build.XXXXXX")
cleanup() {
  docker run --rm \
    -v "$BUILD_ROOT:/build" \
    "$JDK_IMAGE" \
    chown -R "$(id -u):$(id -g)" /build >/dev/null 2>&1 || true
  rm -rf -- "$BUILD_ROOT"
}
trap cleanup EXIT

if [[ -n "${J2ME_PFB_PROJECT_ROOT:-}" ]]; then
  [[ "${J2ME_PFB_CANDIDATE_BUILD:-}" == 1 && -z "${GITHUB_REF_TYPE:-}" ]] || {
    echo "PFB dependency worktrees are allowed only in explicit local candidate builds." >&2
    exit 1
  }
  node "$PROJECT_ROOT/scripts/pfb-dependency-snapshot.mjs" "$J2ME_PFB_PROJECT_ROOT" "$BUILD_ROOT"
else
git clone --quiet --no-checkout --shared "$CACHE_ROOT/miniJVM" "$BUILD_ROOT/miniJVM"
git -C "$BUILD_ROOT/miniJVM" checkout --quiet --detach "$MINIJVM_COMMIT"
fi
git -C "$CACHE_ROOT/TinySoundFont" show "$TINYSOUNDFONT_COMMIT:tsf.h" \
  > "$BUILD_ROOT/miniJVM/desktop/glfw_gui/c/tsf.h"
git -C "$CACHE_ROOT/TinySoundFont" show "$TINYSOUNDFONT_COMMIT:tml.h" \
  > "$BUILD_ROOT/miniJVM/desktop/glfw_gui/c/tml.h"

mkdir -p "$BUILD_ROOT/dist/lib"
cp "$SOUNDFONT_CACHE" "$BUILD_ROOT/dist/lib/TimGM6mb.sf2"

if [[ -z "${J2ME_PFB_PROJECT_ROOT:-}" ]]; then
git clone --quiet --no-checkout --shared "$CACHE_ROOT/freej2meOnMinijvm" "$BUILD_ROOT/freej2meOnMinijvm"
git -C "$BUILD_ROOT/freej2meOnMinijvm" checkout --quiet --detach "$FREEJ2ME_COMMIT"

git clone --quiet --no-checkout --shared "$CACHE_ROOT/freej2me-plus" "$BUILD_ROOT/freej2me-plus"
git -C "$BUILD_ROOT/freej2me-plus" checkout --quiet --detach "$FREEJ2ME_PLUS_COMMIT"
fi

git clone --quiet --no-checkout --shared "$CACHE_ROOT/FFmpeg" "$BUILD_ROOT/FFmpeg"
git -C "$BUILD_ROOT/FFmpeg" checkout --quiet --detach "$FFMPEG_COMMIT"

echo "[1/4] Building miniJVM and FreeJ2ME Java libraries"
docker run --rm \
  -v "$BUILD_ROOT:/build" \
  -v "$PROJECT_ROOT:/project:ro" \
  -w /build \
  "$JDK_IMAGE" \
  bash -lc '
set -euo pipefail

compile_jar() {
  local source_root=$1
  local output_jar=$2
  local boot_classpath=$3
  local classpath=$4
  local classes_dir=$5

  mkdir -p "$classes_dir" "$(dirname "$output_jar")"
  find "$source_root/java" -name "*.java" -print > "$classes_dir/sources.txt"
  javac -source 8 -target 8 -encoding UTF-8 \
    -bootclasspath "$boot_classpath" -cp "$classpath" \
    -d "$classes_dir" @"$classes_dir/sources.txt"
  if [[ -d "$source_root/resource" ]]; then
    cp -R "$source_root/resource/." "$classes_dir/"
  fi
  jar cf "$output_jar" -C "$classes_dir" .
}

MINI=/build/miniJVM
APP=/build/freej2meOnMinijvm
PLUS=/build/freej2me-plus
DIST=/build/dist
mkdir -p "$DIST/lib"

compile_jar "$MINI/minijvm/java/src/main" "$DIST/lib/minijvm_rt.jar" . . /build/classes/minijvm
compile_jar "$MINI/desktop/glfw_gui/java/src/main" "$DIST/lib/glfw_gui.jar" "$DIST/lib/minijvm_rt.jar" . /build/classes/glfw
# Strip the 13 MB desktop XGUI Noto CJK TTF from xgui.jar before packaging:
# J2ME games render all text (including CJK) through BitmapFont (/12txt.fnt).
mkdir -p /build/classes/xgui
find "$MINI/extlib/xgui/src/main/java" -name "*.java" -print > /build/classes/xgui/sources.txt
javac -source 8 -target 8 -encoding UTF-8 \
  -bootclasspath "$DIST/lib/minijvm_rt.jar" -cp "$DIST/lib/glfw_gui.jar" \
  -d /build/classes/xgui @/build/classes/xgui/sources.txt
if [[ -d "$MINI/extlib/xgui/src/main/resource" ]]; then
  cp -R "$MINI/extlib/xgui/src/main/resource/." /build/classes/xgui/
  rm -f /build/classes/xgui/res/NotoEmoji+NotoSansCJKSC-Regular.ttf
fi
jar cf "$DIST/lib/xgui.jar" -C /build/classes/xgui .
mkdir -p /build/classes/xgui-tests
javac -source 8 -target 8 -encoding UTF-8 \
  -bootclasspath "$DIST/lib/minijvm_rt.jar" \
  -cp "$DIST/lib/glfw_gui.jar:$DIST/lib/xgui.jar" \
  -d /build/classes/xgui-tests \
  "$MINI/extlib/xgui/src/test/java/org/mini/apploader/AppLoaderClassPathTest.java"
java -cp "/build/classes/xgui-tests:$DIST/lib/xgui.jar:$DIST/lib/glfw_gui.jar:$DIST/lib/minijvm_rt.jar" \
  org.mini.apploader.AppLoaderClassPathTest
bash "$MINI/minijvm/test/gui-publication/run-test.sh" "$DIST/lib"

# Build FreeJ2ME-Plus from the pinned fork source with the full JDK 8 API. The
# miniJVM adapter supplies the AWT and Java Sound implementations at runtime.
mkdir -p /build/classes/freej2me-plus
find "$PLUS/src" -name "*.java" ! -path "$PLUS/src/libretro/*" -print > /build/classes/freej2me-plus/sources.txt
javac -source 8 -target 8 -encoding UTF-8 \
  -d /build/classes/freej2me-plus @/build/classes/freej2me-plus/sources.txt
cp -R "$PLUS/resources/." /build/classes/freej2me-plus/
cp -R "$PLUS/META-INF/." /build/classes/freej2me-plus/META-INF/
jar cf "$DIST/lib/freej2me-plus.jar" -C /build/classes/freej2me-plus .
java -cp /build/classes/freej2me-plus org.recompile.mobile.MiniJvmPlatformPlayerTest
java -cp /build/classes/freej2me-plus org.recompile.mobile.MiniJvmKeyStateTest
java -Djava.awt.headless=true -cp /build/classes/freej2me-plus org.recompile.mobile.MiniJvmDisplayTransitionTest
java -Djava.awt.headless=true -cp /build/classes/freej2me-plus org.recompile.mobile.MiniJvmAlphaCompositingTest
java -Djava.awt.headless=true -cp /build/classes/freej2me-plus org.recompile.mobile.MiniJvmPixelBlitterTest
java -cp /build/classes/freej2me-plus org.recompile.freej2me.MiniJvmFrontendProfileTest
java -cp /build/classes/freej2me-plus javax.microedition.m3g.MiniJvmGraphics3DBackendTest

mkdir -p /build/classes/freej2me
find "$APP/src/main/java" -name "*.java" \
  -print > /build/classes/freej2me/sources.txt
javac -source 8 -target 8 -encoding UTF-8 \
  -bootclasspath "$DIST/lib/minijvm_rt.jar" \
  -cp "$DIST/lib/glfw_gui.jar:$DIST/lib/xgui.jar:$DIST/lib/freej2me-plus.jar" \
  -d /build/classes/freej2me @/build/classes/freej2me/sources.txt
source /project/scripts/adapter-resources.sh
copy_adapter_resources "$APP/src/main/resource" /build/classes/freej2me
mkdir -p /build/classes/fontgen
javac -source 8 -target 8 -encoding UTF-8 -d /build/classes/fontgen /project/scripts/GenerateSupplementFont.java
java -Djava.awt.headless=true -cp /build/classes/fontgen GenerateSupplementFont \
  "$APP/src/main/resource/12txt.fnt" \
  "$MINI/extlib/xgui/src/main/resource/res/NotoEmoji+NotoSansCJKSC-Regular.ttf" \
  /build/classes/freej2me/12txt_ext.bin
java -Djava.awt.headless=true -cp /build/classes/fontgen GenerateSupplementFont \
  --standalone 16 13 13 5 15.0 \
  "$MINI/extlib/xgui/src/main/resource/res/NotoEmoji+NotoSansCJKSC-Regular.ttf" \
  /build/classes/freej2me/16txt.bin
mkdir -p /build/classes/freej2me/lib
cp "$DIST/lib/freej2me-plus.jar" /build/classes/freej2me/lib/freej2me.jar
jar cf "$DIST/lib/freej2meonminijvm.jar" -C /build/classes/freej2me .

if [[ -d "$APP/src/test/java" ]]; then
  mkdir -p /build/classes/freej2me-tests
  find "$APP/src/test/java" -name "*.java" -print > /build/classes/freej2me-tests/sources.txt
  javac -source 8 -target 8 -encoding UTF-8 \
    -cp "/build/classes/freej2me:$DIST/lib/freej2me-plus.jar" \
    -d /build/classes/freej2me-tests @/build/classes/freej2me-tests/sources.txt
  java -cp "/build/classes/freej2me:/build/classes/freej2me-tests:$DIST/lib/freej2me-plus.jar" \
    org.mini.awt.ArgbBlitterTest
  java -cp "/build/classes/freej2me:/build/classes/freej2me-tests:$DIST/lib/freej2me-plus.jar" \
    com.ebsee.emu.audio.ExactLengthReaderTest
  java -cp "/build/classes/freej2me:/build/classes/freej2me-tests:$DIST/lib/freej2me-plus.jar" \
    com.ebsee.emu.audio.DeferredAudioHandleTest
  java -cp "/build/classes/freej2me:/build/classes/freej2me-tests:$DIST/lib/freej2me-plus.jar" \
    com.ebsee.emu.CompatibilityProfileReaderTest
  java -cp /build/classes/freej2me-tests com.ebsee.emu.MidiCompatibilityTest /build/classes/freej2me
  java -cp "/build/classes/freej2me:/build/classes/freej2me-tests:$DIST/lib/freej2me-plus.jar" \
    com.mascotcapsule.micro3d.v3.MiniJvmMicro3dCoreTest
fi

mkdir -p /build/classes/launcher
find /project/src/java -name "*.java" -print > /build/classes/launcher/sources.txt
javac -source 8 -target 8 -encoding UTF-8 \
  -bootclasspath "$DIST/lib/minijvm_rt.jar" \
  -cp "$DIST/lib/glfw_gui.jar:$DIST/lib/xgui.jar" \
  -d /build/classes/launcher @/build/classes/launcher/sources.txt
jar cf "$DIST/lib/webj2me.jar" -C /build/classes/launcher .

mkdir -p /build/classes/lifecycle
javac -source 8 -target 8 -encoding UTF-8 \
  -cp "$DIST/lib/freej2me-plus.jar" \
  -d /build/classes/lifecycle /project/test/java/org/j2me/test/LifecycleMidlet.java
jar cfm /build/lifecycle.jar /project/test/java/lifecycle.mf -C /build/classes/lifecycle .
mkdir -p /build/classes/presentation
javac -source 8 -target 8 -encoding UTF-8 \
  -cp "$DIST/lib/freej2me-plus.jar" \
  -d /build/classes/presentation /project/test/java/org/j2me/test/PresentationMidlet.java
jar cfm /build/presentation.jar /project/test/java/presentation.mf -C /build/classes/presentation .
mkdir -p /build/classes/instant-checkpoint
javac -source 8 -target 8 -encoding UTF-8 \
  -cp "$DIST/lib/freej2me-plus.jar" \
  -d /build/classes/instant-checkpoint /project/test/java/org/j2me/test/InstantCheckpointMidlet.java
jar cfm /build/instant-checkpoint.jar /project/test/java/instant-checkpoint.mf -C /build/classes/instant-checkpoint .
mkdir -p /build/classes/rms-persistence
javac -source 8 -target 8 -encoding UTF-8 \
  -cp "$DIST/lib/freej2me-plus.jar" \
  -d /build/classes/rms-persistence /project/test/java/org/j2me/test/RmsPersistenceMidlet.java
jar cfm /build/rms-persistence.jar /project/test/java/rms-persistence.mf -C /build/classes/rms-persistence .
mkdir -p /build/classes/rendering-performance
javac -source 8 -target 8 -encoding UTF-8 \
  -bootclasspath "$DIST/lib/minijvm_rt.jar" \
  -cp "$DIST/lib/freej2meonminijvm.jar:$DIST/lib/freej2me-plus.jar:$DIST/lib/glfw_gui.jar:$DIST/lib/xgui.jar" \
  -d /build/classes/rendering-performance /project/test/java/org/j2me/test/RenderingPerformanceMidlet.java
jar cfm /build/rendering-performance.jar /project/test/java/rendering-performance.mf -C /build/classes/rendering-performance .
mkdir -p /build/classes/alpha-compositing
javac -source 8 -target 8 -encoding UTF-8 \
  -cp "$DIST/lib/freej2me-plus.jar:$DIST/lib/glfw_gui.jar" \
  -d /build/classes/alpha-compositing /project/test/java/org/j2me/test/AlphaCompositingMidlet.java
jar cfm /build/alpha-compositing.jar /project/test/java/alpha-compositing.mf -C /build/classes/alpha-compositing .
mkdir -p /build/classes/startup-fixtures
javac -source 8 -target 8 -cp "$DIST/lib/freej2me-plus.jar" -d /build/classes/startup-fixtures \
  /project/test/java/org/j2me/test/StartupFixtureMidlet.java /project/test/java/org/j2me/test/NativeSaveFixtureMidlet.java /project/test/java/org/j2me/test/NativeIoFixtureMidlet.java
cp /project/.cache/io-payload.bin /build/classes/startup-fixtures/io-payload.bin
for kind in single multi reordered loop prompt fail native-save native-io; do
  jar cfm "/build/startup-$kind.jar" "/project/test/java/startup-$kind.mf" -C /build/classes/startup-fixtures .
done
java -cp /build/classes/freej2me-plus javax.microedition.rms.RecordStoreStorageTest
java -Djava.awt.headless=true -cp /build/classes/freej2me-plus org.recompile.mobile.MiniJvmRecordStoreTest /build/lifecycle.jar
mkdir -p /build/classes/vm-tests
javac -source 8 -target 8 -d /build/classes/vm-tests "$MINI/minijvm/test/java/ClassInitializationTest.java" "$MINI/minijvm/test/java/ClassInitializationReentryTest.java"
# freej2me-plus.jar is already embedded inside freej2meonminijvm.jar as lib/freej2me.jar;
# remove the duplicate top-level copy before preloading /build/dist into runtime.data.
rm -f "$DIST/lib/freej2me-plus.jar"
'

echo "[2/4] Compiling miniJVM to WebAssembly"
mkdir -p "$BUILD_ROOT/wasm"
docker run --rm \
  -v "$BUILD_ROOT:/build" \
  -w /build/miniJVM \
  "$EMSCRIPTEN_IMAGE" \
  bash -lc '
set -euo pipefail
mapfile -t vm_sources < <(find minijvm/c -type f -name "*.c" ! -path "*/utils/sljit/*" ! -path "*/utils/mimalloc/*" ! -path "*/cmake-*" ! -path "*/.*")
mapfile -t gui_sources < <(find desktop/glfw_gui/c -type f -name "*.c" ! -path "*/glad/glad.c")

bash minijvm/test/native/run-zip-test.sh
bash minijvm/test/native/run-lock-test.sh
bash minijvm/test/native/run-io-test.sh
bash minijvm/test/native/run-vm-test.sh /build/dist/lib /build/classes/vm-tests:/build/classes/freej2me-tests \
  com.ebsee.emu.GraphicsClipAndFontTest:GRAPHICS_CLIP_AND_FONT_VERIFIED

cc -std=c11 -O2 -Wall -Wextra -Werror desktop/glfw_gui/test/pixel_buffer_test.c -lm -o /build/pixel-buffer-test
/build/pixel-buffer-test

emcc -O3 -msimd128 -o /build/wasm/runtime.js \
  -D EMSCRIPTEN_WINAPP \
  -I desktop/glfw_gui/c/deps/include \
  -I minijvm/c/jvm -I minijvm/c/utils -I minijvm/c/utils/sljit \
  -I minijvm/c/utils/https -I minijvm/c/utils/https/mbedtls/include \
  "${vm_sources[@]}" "${gui_sources[@]}" \
  --preload-file /build/dist@/ \
  -pthread -lm -ldl -lglfw3 -lidbfs.js \
  -s USE_PTHREADS=1 -s PTHREAD_POOL_SIZE=10 \
  -s USE_WEBGL2=1 -s USE_GLFW=3 -s MIN_WEBGL_VERSION=2 -s MAX_WEBGL_VERSION=2 \
  -s INITIAL_MEMORY=134217728 -s ALLOW_MEMORY_GROWTH=1 \
  -s FORCE_FILESYSTEM=1 -s EXIT_RUNTIME=0 \
  -s MODULARIZE=1 -s EXPORT_ES6=1 -s EXPORT_NAME=createJ2meModule \
  -s EXPORTED_FUNCTIONS="[\"_main\",\"_malloc\",\"_free\"]" \
  -s EXPORTED_RUNTIME_METHODS="[\"ccall\",\"FS\",\"callMain\",\"PThread\",\"GLFW\",\"addRunDependency\",\"removeRunDependency\"]" \
  -s ERROR_ON_UNDEFINED_SYMBOLS=0 \
  -s WARN_ON_UNDEFINED_SYMBOLS=0 \
  -s ENVIRONMENT=web,worker
'

echo "[3/4] Building the FFmpeg audio-only transcoder"
mkdir -p "$BUILD_ROOT/audio-transcoder"
docker run --rm \
  -v "$BUILD_ROOT:/build" \
  -v "$PROJECT_ROOT:/project:ro" \
  -w /build/FFmpeg \
  "$EMSCRIPTEN_IMAGE" \
  bash -lc '
set -euo pipefail
emconfigure ./configure \
  --prefix=/build/ffmpeg-install \
  --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib --nm=emnm \
  --arch=wasm32 --target-os=none --enable-cross-compile \
  --disable-all --disable-autodetect --disable-programs --disable-doc \
  --disable-debug --disable-network --disable-pthreads --disable-asm \
  --enable-avcodec --enable-avformat --enable-avutil --enable-swresample \
  --enable-demuxer=aac,amr,mp3,mov,wav \
  --enable-parser=aac,aac_latm,amr,mpegaudio \
  --enable-decoder=aac,aac_fixed,aac_latm,amrnb,amrwb,mp3,mp3float,adpcm_ima_wav,adpcm_ms,adpcm_yamaha,pcm_u8,pcm_s8,pcm_s16le,pcm_s16be,pcm_alaw,pcm_mulaw \
  --enable-small --extra-cflags=-O3
emmake make -j"$(nproc)"
emmake make install

emcc -O3 -flto --no-entry \
  -I/build/ffmpeg-install/include \
  /project/third_party/audio-transcoder/transcode.c \
  -Wl,--start-group \
  /build/ffmpeg-install/lib/libavformat.a \
  /build/ffmpeg-install/lib/libavcodec.a \
  /build/ffmpeg-install/lib/libswresample.a \
  /build/ffmpeg-install/lib/libavutil.a \
  -Wl,--end-group \
  -s MODULARIZE=1 -s EXPORT_NAME=createFfmpegAudioTranscoder \
  -s ENVIRONMENT=worker -s FILESYSTEM=0 \
  -s INITIAL_MEMORY=33554432 -s ALLOW_MEMORY_GROWTH=1 \
  -s EXPORTED_FUNCTIONS="[\"_malloc\",\"_free\",\"_transcode\",\"_ob_get_data\",\"_ob_get_size\",\"_ob_free\"]" \
  -o /build/audio-transcoder/audio-transcoder.glue.js
'

echo "[4/4] Publishing runtime artifacts"
find "$OUTPUT_ROOT" -mindepth 1 -maxdepth 1 -type f ! -name .gitkeep -delete
cp "$BUILD_ROOT"/wasm/runtime.* "$OUTPUT_ROOT/"
cp "$BUILD_ROOT/audio-transcoder/audio-transcoder.glue.wasm" "$OUTPUT_ROOT/audio-transcoder.wasm"
cp "$BUILD_ROOT/audio-transcoder/audio-transcoder.glue.js" "$OUTPUT_ROOT/"
cp "$PROJECT_ROOT/web/audio-transcoder.worker.js" "$OUTPUT_ROOT/"
cp "$PROJECT_ROOT/web/runtime-loader.js" "$OUTPUT_ROOT/"
mkdir -p "$PROJECT_ROOT/.cache/test-runtime"
cp "$BUILD_ROOT/lifecycle.jar" "$BUILD_ROOT/instant-checkpoint.jar" "$BUILD_ROOT/rms-persistence.jar" "$BUILD_ROOT/rendering-performance.jar" "$BUILD_ROOT/alpha-compositing.jar" "$BUILD_ROOT/presentation.jar" "$BUILD_ROOT"/startup-*.jar "$PROJECT_ROOT/.cache/test-runtime/"

if [[ -f "$BUILD_ROOT/build-inputs.json" ]]; then
  cp "$BUILD_ROOT/build-inputs.json" "$OUTPUT_ROOT/build-inputs.json"
else
  node -e 'process.stdout.write(JSON.stringify({schemaVersion:1,kind:"PINNED_COMMITS",inputs:process.argv.slice(1)}))' \
    "$MINIJVM_COMMIT" "$FREEJ2ME_COMMIT" "$FREEJ2ME_PLUS_COMMIT" > "$OUTPUT_ROOT/build-inputs.json"
fi

echo "Runtime built in $OUTPUT_ROOT"
