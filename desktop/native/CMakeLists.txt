# tabshare_engine.node, the desktop audio engine (loaded by engine.mjs). Built with cmake-js:
#   npm run build:native   (from desktop/)
# Windows: hosts VST3 plugins in process (JUCE).
# macOS:   JUCE-free; the plugins run in tabshare_plugin_host (see vst.cpp, host.cpp).
cmake_minimum_required(VERSION 3.22)
# macOS: universal (Apple Silicon + Intel), so both Mac apps ship the same binaries. FORCE beats the single arch cmake-js
# passes; set here rather than on the command line because npm runs scripts in cmd.exe on Windows, which splits on ';'.
if(APPLE)
  set(CMAKE_OSX_ARCHITECTURES "arm64;x86_64" CACHE STRING "" FORCE)
  # The app's own minimum (Electron's LSMinimumSystemVersion); the default is the build machine's macOS.
  set(CMAKE_OSX_DEPLOYMENT_TARGET "13.0" CACHE STRING "" FORCE)
endif()
project(tabshare_engine VERSION 0.1.0 LANGUAGES C CXX)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")

include(FetchContent)
FetchContent_Declare(JUCE GIT_REPOSITORY https://github.com/juce-framework/JUCE.git GIT_TAG 8.0.15 GIT_SHALLOW TRUE)
FetchContent_MakeAvailable(JUCE)

set(JUCE_DEFS
  JUCE_PLUGINHOST_VST3=1 JUCE_PLUGINHOST_VST=0 JUCE_PLUGINHOST_AU=0 JUCE_PLUGINHOST_LADSPA=0 JUCE_PLUGINHOST_LV2=0
  JUCE_STANDALONE_APPLICATION=0 JUCE_WEB_BROWSER=0 JUCE_USE_CURL=0 JUCE_DISPLAY_SPLASH_SCREEN=0
  JUCE_MODAL_LOOPS_PERMITTED=1)
set(JUCE_LIBS juce::juce_audio_processors juce::juce_gui_basics juce::juce_recommended_config_flags)

execute_process(COMMAND node -p "require('node-addon-api').include" WORKING_DIRECTORY ${CMAKE_SOURCE_DIR}/.. OUTPUT_VARIABLE NODE_ADDON_API_DIR OUTPUT_STRIP_TRAILING_WHITESPACE)
string(REPLACE "\"" "" NODE_ADDON_API_DIR ${NODE_ADDON_API_DIR})

# Device I/O: RtAudio (ASIO / Core Audio), patched to load only the ASIO driver you picked.
FetchContent_Declare(rtaudio GIT_REPOSITORY https://github.com/thestk/rtaudio.git GIT_TAG 6.0.1 GIT_SHALLOW TRUE
  PATCH_COMMAND ${CMAKE_COMMAND} -P ${CMAKE_CURRENT_SOURCE_DIR}/patch-rtaudio.cmake UPDATE_DISCONNECTED TRUE
  SOURCE_SUBDIR no-cmake) # sources only, compiled below
FetchContent_MakeAvailable(rtaudio)
add_library(tabshare_rtaudio STATIC ${rtaudio_SOURCE_DIR}/RtAudio.cpp)
target_include_directories(tabshare_rtaudio PUBLIC ${rtaudio_SOURCE_DIR})
if(WIN32)
  set(ASIO ${rtaudio_SOURCE_DIR}/include)
  target_sources(tabshare_rtaudio PRIVATE ${ASIO}/asio.cpp ${ASIO}/asiodrivers.cpp ${ASIO}/asiolist.cpp ${ASIO}/iasiothiscallresolver.cpp)
  target_include_directories(tabshare_rtaudio PRIVATE ${ASIO})
  target_compile_definitions(tabshare_rtaudio PRIVATE __WINDOWS_ASIO__)
else()
  target_compile_definitions(tabshare_rtaudio PRIVATE __MACOSX_CORE__)
  target_link_libraries(tabshare_rtaudio PUBLIC "-framework CoreAudio" "-framework CoreFoundation")
endif()

# Amp models: NeuralAmpModelerCore (MIT), the same version and options as the iOS app (mobile/scripts/fetch-nam.sh).
FetchContent_Declare(namcore GIT_REPOSITORY https://github.com/sdatkinson/NeuralAmpModelerCore.git GIT_TAG v0.6.0 GIT_SHALLOW TRUE
  GIT_SUBMODULES Dependencies/eigen SOURCE_SUBDIR no-cmake)
FetchContent_MakeAvailable(namcore)
file(GLOB_RECURSE NAM_SRC ${namcore_SOURCE_DIR}/NAM/*.cpp)
# OBJECT, not STATIC: NAM registers its architectures from static objects, which a linker drops from a static library.
add_library(tabshare_nam OBJECT ${NAM_SRC})
target_include_directories(tabshare_nam SYSTEM PUBLIC ${namcore_SOURCE_DIR} ${namcore_SOURCE_DIR}/Dependencies
  ${namcore_SOURCE_DIR}/Dependencies/nlohmann ${namcore_SOURCE_DIR}/Dependencies/eigen)
target_compile_definitions(tabshare_nam PUBLIC NAM_SAMPLE_FLOAT=1 NAM_ENABLE_A2_FAST=1 NOMINMAX _USE_MATH_DEFINES)
if(MSVC)
  target_compile_options(tabshare_nam PRIVATE /bigobj /w)
endif()

# Room audio: SonoBus's networking, so desktop apps in a room hear each other's instruments.
# AOO = SonoBus's fork (BSD), the protocol aoo.sonobus.net speaks.
FetchContent_Declare(opus GIT_REPOSITORY https://github.com/xiph/opus.git GIT_TAG v1.5.2 GIT_SHALLOW TRUE)
set(OPUS_BUILD_TESTING OFF CACHE BOOL "" FORCE)
set(OPUS_BUILD_PROGRAMS OFF CACHE BOOL "" FORCE)
set(OPUS_INSTALL_PKG_CONFIG_MODULE OFF CACHE BOOL "" FORCE)
set(OPUS_INSTALL_CMAKE_CONFIG_MODULE OFF CACHE BOOL "" FORCE)
FetchContent_MakeAvailable(opus)
FetchContent_Declare(aoo GIT_REPOSITORY https://github.com/essej/aoo.git GIT_TAG 9960da7f277b2e0a4ef2725c33895559b634cab7
  SOURCE_SUBDIR no-cmake) # sources only, compiled below
FetchContent_MakeAvailable(aoo)
set(AOO ${aoo_SOURCE_DIR})
# AOO includes <opus/opus_multistream.h>; opus's own include dir has the headers at the top level.
file(COPY ${opus_SOURCE_DIR}/include/ DESTINATION ${CMAKE_CURRENT_BINARY_DIR}/opusinc/opus)
add_library(tabshare_aoo STATIC
  ${AOO}/lib/src/client.cpp ${AOO}/lib/src/server.cpp ${AOO}/lib/src/codec_opus.cpp ${AOO}/lib/src/codec_pcm.cpp
  ${AOO}/lib/src/common.cpp ${AOO}/lib/src/net_utils.cpp ${AOO}/lib/src/sink.cpp ${AOO}/lib/src/source.cpp
  ${AOO}/lib/src/sync.cpp ${AOO}/lib/src/time.cpp ${AOO}/deps/md5/md5.c
  ${AOO}/deps/oscpack/osc/OscOutboundPacketStream.cpp ${AOO}/deps/oscpack/osc/OscReceivedElements.cpp
  ${AOO}/deps/oscpack/osc/OscTypes.cpp)
target_include_directories(tabshare_aoo PUBLIC ${AOO}/lib ${AOO}/deps ${CMAKE_CURRENT_BINARY_DIR}/opusinc)
target_compile_definitions(tabshare_aoo PUBLIC USE_CODEC_OPUS=1 AOO_TIMEFILTER_CHECK=0 AOO_STATIC OSC_HOST_LITTLE_ENDIAN=1
  _WINSOCK_DEPRECATED_NO_WARNINGS _CRT_SECURE_NO_WARNINGS NOMINMAX)
target_link_libraries(tabshare_aoo PUBLIC opus)

add_library(tabshare_engine SHARED engine.cpp vst.cpp net/addon.cpp net/room.cpp ${CMAKE_JS_SRC})
set_target_properties(tabshare_engine PROPERTIES PREFIX "" SUFFIX ".node")
target_include_directories(tabshare_engine PRIVATE ${CMAKE_JS_INC} ${NODE_ADDON_API_DIR})
target_compile_definitions(tabshare_engine PRIVATE NAPI_VERSION=8 NAPI_DISABLE_CPP_EXCEPTIONS)
target_link_libraries(tabshare_engine PRIVATE ${CMAKE_JS_LIB} tabshare_rtaudio tabshare_nam tabshare_aoo)

if(APPLE)
  add_executable(tabshare_plugin_host host.cpp plugins.cpp)
  target_compile_definitions(tabshare_plugin_host PRIVATE ${JUCE_DEFS})
  target_link_libraries(tabshare_plugin_host PRIVATE ${JUCE_LIBS})
  # Next to the addon, where engine.mjs looks for it.
  set_target_properties(tabshare_plugin_host PROPERTIES RUNTIME_OUTPUT_DIRECTORY $<TARGET_FILE_DIR:tabshare_engine>)
else()
  target_sources(tabshare_engine PRIVATE plugins.cpp)
  target_compile_definitions(tabshare_engine PRIVATE ${JUCE_DEFS})
  target_link_libraries(tabshare_engine PRIVATE ${JUCE_LIBS} avrt ws2_32)
endif()

if(MSVC AND CMAKE_JS_NODELIB_DEF AND CMAKE_JS_NODELIB_TARGET)
  execute_process(COMMAND ${CMAKE_AR} /def:${CMAKE_JS_NODELIB_DEF} /out:${CMAKE_JS_NODELIB_TARGET} ${CMAKE_STATIC_LINKER_FLAGS})
endif()
