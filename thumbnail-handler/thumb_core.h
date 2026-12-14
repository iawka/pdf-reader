// Folio Reader thumbnail handler — platform-neutral rendering core.
// Renders page 1 of a PDF (held in memory) with PDFium into a BGRA image that fits
// inside a cx × cx square. Used by the Windows Explorer thumbnail DLL and by the
// Linux test harness, so the rendering logic can be tested off Windows.
#pragma once
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

// Function pointers resolved at runtime from pdfium.dll / libpdfium.so.
typedef struct PdfiumApi {
  void (*InitLibrary)(void);
  void* (*LoadMemDocument64)(const void* data, size_t size, const char* password);
  void* (*LoadCustomDocument)(void* file_access, const char* password);
  void (*CloseDocument)(void* doc);
  int (*GetPageCount)(void* doc);
  void* (*LoadPage)(void* doc, int index);
  void (*ClosePage)(void* page);
  float (*GetPageWidthF)(void* page);
  float (*GetPageHeightF)(void* page);
  void* (*BitmapCreateEx)(int width, int height, int format, void* first_scan, int stride);
  int (*BitmapFillRect)(void* bitmap, int left, int top, int width, int height, unsigned long color);
  void (*RenderPageBitmap)(void* bitmap, void* page, int start_x, int start_y, int size_x, int size_y, int rotate, int flags);
  void (*BitmapDestroy)(void* bitmap);
  unsigned long (*GetLastError)(void);
} PdfiumApi;

// Resolve every function with `lookup(handle, name)`. Returns 1 if all were found.
int folio_pdfium_bind(PdfiumApi* api, void* handle, void* (*lookup)(void* handle, const char* name));

// Status codes.
enum { FOLIO_OK = 0, FOLIO_EBADARG = 1, FOLIO_ELOAD = 2, FOLIO_ENOPAGE = 3, FOLIO_ENOMEM = 4, FOLIO_ERENDER = 5 };

// Random-access reader: copy `size` bytes starting at `pos` into buf. Return 1 on success, 0 on failure.
// (Same signature PDFium uses; `unsigned long` is 32-bit on Windows, so files up to 4 GB.)
typedef int (*FolioGetBlock)(void* param, unsigned long pos, unsigned char* buf, unsigned long size);

// Like folio_render_first_page, but PDFium reads only the parts of the file it needs through
// get_block, so even very large PDFs need only a few MB of memory.
int folio_render_first_page_stream(const PdfiumApi* api, unsigned long file_len, FolioGetBlock get_block,
                                   void* param, int cx, unsigned char** out_bgra, int* out_w, int* out_h);

// Render page 1 so it fits inside cx × cx pixels (aspect ratio kept, at least 1 px each way).
// On success *out_bgra points to malloc'd top-down BGRA pixels (stride = width * 4, alpha = 255);
// the caller frees it. Encrypted PDFs fail with FOLIO_ELOAD. Not thread-safe: serialise calls.
int folio_render_first_page(const PdfiumApi* api, const void* pdf, size_t pdf_len, int cx,
                            unsigned char** out_bgra, int* out_w, int* out_h);

#ifdef __cplusplus
}
#endif
