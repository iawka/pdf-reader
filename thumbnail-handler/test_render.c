// Linux test harness for thumb_core: renders page 1 of each PDF given and writes a PPM image.
//   test_render <libpdfium.so> <size> <in.pdf> <out.ppm> [<in.pdf> <out.ppm> ...]
#define _FILE_OFFSET_BITS 64
#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>

#include "thumb_core.h"

static void* lookup(void* h, const char* name) { return dlsym(h, name); }

// Streaming reader over a FILE*, counting how many bytes PDFium actually asks for.
typedef struct { FILE* f; unsigned long long bytes_read; int calls; } Reader;
static int get_block(void* param, unsigned long pos, unsigned char* buf, unsigned long size) {
  Reader* r = (Reader*)param;
  if (fseeko(r->f, (off_t)pos, SEEK_SET) != 0) return 0;
  if (fread(buf, 1, size, r->f) != size) return 0;
  r->bytes_read += size;
  r->calls++;
  return 1;
}

static unsigned char* read_all(const char* path, size_t* len) {
  FILE* f = fopen(path, "rb");
  if (!f) return NULL;
  fseek(f, 0, SEEK_END);
  long n = ftell(f);
  fseek(f, 0, SEEK_SET);
  unsigned char* buf = malloc(n > 0 ? n : 1);
  *len = fread(buf, 1, n, f);
  fclose(f);
  return buf;
}

int main(int argc, char** argv) {
  if (argc < 5 || (argc - 3) % 2) { fprintf(stderr, "usage: %s lib size in out [in out...]\n", argv[0]); return 2; }
  void* h = dlopen(argv[1], RTLD_NOW);
  if (!h) { fprintf(stderr, "dlopen: %s\n", dlerror()); return 1; }
  PdfiumApi api;
  if (!folio_pdfium_bind(&api, h, lookup)) { fprintf(stderr, "bind failed\n"); return 1; }
  api.InitLibrary();
  int size = atoi(argv[2]), failures = 0;
  for (int i = 3; i < argc; i += 2) {
    unsigned char* px = NULL;
    int w = 0, hgt = 0, rc;
    unsigned char* pdf = NULL;
    if (getenv("STREAM")) {  // streaming mode, as the Windows handler now does
      Reader r = {fopen(argv[i], "rb"), 0, 0};
      if (!r.f) { rc = -1; } else {
        fseeko(r.f, 0, SEEK_END);
        unsigned long long len = (unsigned long long)ftello(r.f);
        rc = folio_render_first_page_stream(&api, (unsigned long)len, get_block, &r, size, &px, &w, &hgt);
        printf("%s (%.1f MB) -> rc=%d %dx%d, read %.2f MB in %d calls\n", argv[i], len / 1048576.0, rc, w, hgt,
               r.bytes_read / 1048576.0, r.calls);
        fclose(r.f);
      }
    } else {
      size_t len = 0;
      pdf = read_all(argv[i], &len);
      rc = pdf ? folio_render_first_page(&api, pdf, len, size, &px, &w, &hgt) : -1;
      printf("%s -> rc=%d %dx%d\n", argv[i], rc, w, hgt);
    }
    if (rc == FOLIO_OK) {
      FILE* o = fopen(argv[i + 1], "wb");
      fprintf(o, "P6\n%d %d\n255\n", w, hgt);
      for (long p = 0; p < (long)w * hgt; p++) { fputc(px[p * 4 + 2], o); fputc(px[p * 4 + 1], o); fputc(px[p * 4], o); }
      fclose(o);
    } else failures++;
    free(px);
    free(pdf);
  }
  return failures ? 3 : 0;
}
