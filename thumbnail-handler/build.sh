#!/bin/sh
# Builds the Windows thumbnail handler with MinGW-w64 (works on Linux or Windows/MSYS2).
#   PDFIUM_DIR = extracted pdfium-win-x64 package from https://github.com/bblanchon/pdfium-binaries
set -e
cd "$(dirname "$0")"
PDFIUM_DIR=${PDFIUM_DIR:?set PDFIUM_DIR to the extracted pdfium-win-x64 folder}
mkdir -p dist
x86_64-w64-mingw32-gcc -O2 -Wall -Wextra -c thumb_core.c -o dist/thumb_core.o
x86_64-w64-mingw32-g++ -O2 -Wall -Wextra -fno-exceptions -fno-rtti -c folio_thumbnails.cpp -o dist/folio_thumbnails.o
x86_64-w64-mingw32-g++ -shared -s -static -static-libgcc -static-libstdc++ \
  -o dist/folio-thumbnails.dll dist/folio_thumbnails.o dist/thumb_core.o folio-thumbnails.def \
  -lole32 -luuid -lgdi32 -ladvapi32 -luser32
rm -f dist/*.o
cp "$PDFIUM_DIR/bin/pdfium.dll" dist/pdfium.dll
cp "$PDFIUM_DIR/LICENSE" dist/PDFIUM-LICENSE.txt
echo "built dist/folio-thumbnails.dll"
