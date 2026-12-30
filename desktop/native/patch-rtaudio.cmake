# Two ASIO fixes to RtAudio 6.0.1 (run by FetchContent in RtAudio's source folder; safe to run twice).
file(READ RtAudio.cpp code)
if(code MATCHES "tabShare patch")
  return()
endif()
function(patch anchor replacement)
  string(FIND "${code}" "${anchor}" at)
  if(at EQUAL -1)
    message(FATAL_ERROR "RtAudio.cpp changed; anchor not found: ${anchor}")
  endif()
  string(REPLACE "${anchor}" "${replacement}" code "${code}")
  set(code "${code}" PARENT_SCOPE)
endfunction()

# 1. Listing devices loads every installed ASIO driver. Wrapper drivers (ASIO4ALL, FL Studio ASIO, ...) take over the
#    Windows audio devices when loaded, and a USB call mic stopped delivering audio for good (2026-10-13). With
#    TABSHARE_ASIO_ONLY set (engine.mjs sets it), only that driver is loaded.
patch([[void RtApiAsio :: probeDevices( void )]] [[// tabShare patch (desktop/native/patch-rtaudio.cmake)
static bool tabshareSkipAsio( const std::string &name )
{
  char only[256];
  DWORD n = GetEnvironmentVariableA( "TABSHARE_ASIO_ONLY", only, sizeof only );
  return n > 0 && n < sizeof only && name != std::string( only, n );
}

void RtApiAsio :: probeDevices( void )]])
patch([[      info.name = driverNames.back();]] [[      if ( tabshareSkipAsio( driverNames.back() ) ) continue;
      info.name = driverNames.back();]])

# 2. preferredSampleRate is the highest rate up to 48 kHz, not the one the interface runs at, so starting the rig could
#    flip its clock under other apps. Prefer the current rate.
patch([[  // Determine supported data types ... just check first channel and assume rest are the same.]] [[  {
    ASIOSampleRate current;
    if ( ASIOGetSampleRate( &current ) == ASE_OK && ASIOCanSampleRate( current ) == ASE_OK && current > 0 )
      info.preferredSampleRate = (unsigned int) current;
  }

  // Determine supported data types ... just check first channel and assume rest are the same.]])
file(WRITE RtAudio.cpp "${code}")
