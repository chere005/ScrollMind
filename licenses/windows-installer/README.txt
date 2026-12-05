ScrollMind Windows installer notices

Electron Builder 26.18.0 produces the installer with its NSIS 3.0.4.1 and
NSIS resources 3.4.1 toolsets. See electron-builder-MIT.txt and
NSIS-COPYING.txt. The NSIS sources are available at
https://sourceforge.net/projects/nsis/files/NSIS%203/

The installer uses parts of 7-Zip 19.00 through the Nsis7z plug-in.
7-Zip is licensed under the GNU LGPL. See 7-Zip-19.00-LICENSE.txt,
7-Zip-UnRAR-LICENSE.txt, and LGPL-2.1.txt for the applicable terms.
The source release is available from https://www.7-zip.org/a/7z1900-src.7z
and the plug-in is documented at https://nsis.sourceforge.io/Nsis7z_plug-in.
The versions bundled by Electron Builder credit Igor Pavlov, Nik Medved,
Marek Mizanin, and Stuart Welch.

StdUtils 1.14 is distributed under LGPL 2.1 or later. See LGPL-2.1.txt and
StdUtils-LGPL-clarification.txt. The plug-in includes BLAKE2 and RHash,
whose notices are BLAKE2-CC0.txt and RHash-LICENSE.txt. Source and version
information are available at https://nsis.sourceforge.io/StdUtils_plug-in.

Additional plug-ins are described in their upstream documentation.
  SpiderBanner: https://nsis.sourceforge.io/SpiderBanner_plug-in
  NsProcess: https://nsis.sourceforge.io/NsProcess_plugin
  WinShell (freeware): https://nsis.sourceforge.io/WinShell_plug-in
  UAC (zlib): https://nsis.sourceforge.io/UAC_plug-in

SpiderBanner, NsProcess, and WinShell ship without separate license files.
Electron Builder's toolset maintainers point to the license for the shared
NSIS plug-in API. See the zlib/libpng terms in
NSIS-COPYING.txt and the upstream licensing record at
https://github.com/electron-userland/electron-builder-binaries/issues/248.

Elevate 1.0 is copyright (c) 2007 Johannes Passing and uses the MIT
License. See Elevate-MIT.txt.
