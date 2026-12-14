// Folio Reader thumbnail handler — rendering core (see thumb_core.h).
#include "thumb_core.h"

#include <stdlib.h>
#include <string.h>

#define FPDFBitmap_BGRA 4
#define FPDF_ANNOT 0x01
#define MAX_SIDE 2560  // Explorer asks for up to 2560 px ("extra large icons")

int folio_pdfium_bind(PdfiumApi* api, void* h, void* (*lookup)(void*, const char*)) {
  memset(api, 0, sizeof(*api));
#define BIND(field, name)                         \
  *(void**)(&api->field) = lookup(h, name);       \
  if (!api->field) return 0;
  BIND(InitLibrary, "FPDF_InitLibrary");
  BIND(LoadMemDocument64, "FPDF_LoadMemDocument64");
  BIND(LoadCustomDocument, "FPDF_LoadCustomDocument");
  BIND(CloseDocument, "FPDF_CloseDocument");
  BIND(GetPageCount, "FPDF_GetPageCount");
  BIND(LoadPage, "FPDF_LoadPage");
  BIND(ClosePage, "FPDF_ClosePage");
  BIND(GetPageWidthF, "FPDF_GetPageWidthF");
  BIND(GetPageHeightF, "FPDF_GetPageHeightF");
  BIND(BitmapCreateEx, "FPDFBitmap_CreateEx");
  BIND(BitmapFillRect, "FPDFBitmap_FillRect");
  BIND(RenderPageBitmap, "FPDF_RenderPageBitmap");
  BIND(BitmapDestroy, "FPDFBitmap_Destroy");
  BIND(GetLastError, "FPDF_GetLastError");
#undef BIND
  return 1;
}

// Same layout as PDFium's FPDF_FILEACCESS.
typedef struct {
  unsigned long m_FileLen;
  FolioGetBlock m_GetBlock;
  void* m_Param;
} FolioFileAccess;

// Render page 1 of an already-open document, then close it.
static int render_doc(const PdfiumApi* api, void* doc, int cx, unsigned char** out_bgra, int* out_w, int* out_h) {
  int status = FOLIO_ENOPAGE;
  void* page = NULL;
  void* bmp = NULL;
  unsigned char* pixels = NULL;
  if (cx > MAX_SIDE) cx = MAX_SIDE;

  if (api->GetPageCount(doc) < 1 || !(page = api->LoadPage(doc, 0))) goto done;

  // Page size in points, as displayed (PDFium applies the page's /Rotate).
  double pw = api->GetPageWidthF(page), ph = api->GetPageHeightF(page);
  if (!(pw > 0) || !(ph > 0)) goto done;
  double scale = (pw >= ph) ? cx / pw : cx / ph;
  int w = (int)(pw * scale + 0.5), h = (int)(ph * scale + 0.5);
  if (w < 1) w = 1;
  if (h < 1) h = 1;
  if (w > cx) w = cx;
  if (h > cx) h = cx;

  status = FOLIO_ENOMEM;
  pixels = (unsigned char*)malloc((size_t)w * h * 4);
  if (!pixels) goto done;
  // PDFium draws straight into our buffer: white page, then the content and annotations.
  bmp = api->BitmapCreateEx(w, h, FPDFBitmap_BGRA, pixels, w * 4);
  if (!bmp) goto done;
  status = FOLIO_ERENDER;
  api->BitmapFillRect(bmp, 0, 0, w, h, 0xFFFFFFFFul);
  api->RenderPageBitmap(bmp, page, 0, 0, w, h, 0, FPDF_ANNOT);
  // Opaque thumbnail: force alpha to 255 so Explorer doesn't blend it.
  for (size_t i = 3; i < (size_t)w * h * 4; i += 4) pixels[i] = 0xFF;

  *out_bgra = pixels;
  *out_w = w;
  *out_h = h;
  pixels = NULL;
  status = FOLIO_OK;

done:
  if (bmp) api->BitmapDestroy(bmp);
  free(pixels);
  if (page) api->ClosePage(page);
  api->CloseDocument(doc);
  return status;
}

int folio_render_first_page(const PdfiumApi* api, const void* pdf, size_t pdf_len, int cx,
                            unsigned char** out_bgra, int* out_w, int* out_h) {
  if (!api || !pdf || pdf_len == 0 || cx <= 0 || !out_bgra || !out_w || !out_h) return FOLIO_EBADARG;
  *out_bgra = NULL;
  *out_w = *out_h = 0;
  void* doc = api->LoadMemDocument64(pdf, pdf_len, NULL);
  if (!doc) return FOLIO_ELOAD;  // damaged or password-protected
  return render_doc(api, doc, cx, out_bgra, out_w, out_h);
}

int folio_render_first_page_stream(const PdfiumApi* api, unsigned long file_len, FolioGetBlock get_block,
                                   void* param, int cx, unsigned char** out_bgra, int* out_w, int* out_h) {
  if (!api || file_len == 0 || !get_block || cx <= 0 || !out_bgra || !out_w || !out_h) return FOLIO_EBADARG;
  *out_bgra = NULL;
  *out_w = *out_h = 0;
  // PDFium keeps this pointer until the document is closed, which render_doc does.
  FolioFileAccess access = {file_len, get_block, param};
  void* doc = api->LoadCustomDocument(&access, NULL);
  if (!doc) return FOLIO_ELOAD;
  return render_doc(api, doc, cx, out_bgra, out_w, out_h);
}
