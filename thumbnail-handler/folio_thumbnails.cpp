// Folio Reader — Windows Explorer thumbnail handler for PDF files.
//
// An in-process COM server implementing IInitializeWithStream + IThumbnailProvider.
// Explorer runs thumbnail handlers out of process (in a "COM Surrogate"), so a problem
// here cannot take Explorer down. Rendering is done by pdfium.dll (loaded from the same
// folder as this DLL) via thumb_core.c.
//
// Registration (done by the installers, or `regsvr32 folio-thumbnails.dll` for the current user):
//   HKCU|HKLM\Software\Classes\CLSID\{36DC0A6E-5BE7-4FCA-9630-99EF00B36684}\InprocServer32
//   HKCU|HKLM\Software\Classes\.pdf\ShellEx\{E357FCCD-A995-4576-B01F-234630154E96} = <CLSID>

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <objidl.h>
#include <thumbcache.h>

#include <new>

#include "thumb_core.h"

// {36DC0A6E-5BE7-4FCA-9630-99EF00B36684}
static const CLSID kClsid = {0x36dc0a6e, 0x5be7, 0x4fca, {0x96, 0x30, 0x99, 0xef, 0x00, 0xb3, 0x66, 0x84}};
static const IID kIID_IThumbnailProvider = {0xe357fccd, 0xa995, 0x4576, {0xb0, 0x1f, 0x23, 0x46, 0x30, 0x15, 0x4e, 0x96}};
static const IID kIID_IInitializeWithStream = {0xb824b49d, 0x22ac, 0x4161, {0xac, 0x8a, 0x99, 0x16, 0xe8, 0xfa, 0x3f, 0x7f}};
static const wchar_t kClsidStr[] = L"{36DC0A6E-5BE7-4FCA-9630-99EF00B36684}";
static const wchar_t kThumbShellEx[] = L"{E357FCCD-A995-4576-B01F-234630154E96}";
static const size_t kMaxPdfBytes = 512u * 1024u * 1024u;  // memory fallback only: don't buffer more than 512 MB

static HMODULE g_module = nullptr;
static LONG g_objects = 0;
static LONG g_locks = 0;
static CRITICAL_SECTION g_pdfiumLock;  // PDFium is not thread-safe
static PdfiumApi g_api;
static int g_pdfiumState = 0;  // 0 = not loaded yet, 1 = ready, -1 = failed

static void* LookupProc(void* h, const char* name) {
  return reinterpret_cast<void*>(GetProcAddress(static_cast<HMODULE>(h), name));
}

// Load pdfium.dll from this DLL's folder. Call with g_pdfiumLock held.
static bool EnsurePdfium() {
  if (g_pdfiumState != 0) return g_pdfiumState > 0;
  g_pdfiumState = -1;
  wchar_t path[MAX_PATH];
  DWORD n = GetModuleFileNameW(g_module, path, MAX_PATH);
  if (n == 0 || n >= MAX_PATH) return false;
  wchar_t* slash = wcsrchr(path, L'\\');
  if (!slash || (slash - path) + 11 >= MAX_PATH) return false;
  wcscpy(slash + 1, L"pdfium.dll");
  HMODULE lib = LoadLibraryExW(path, nullptr, LOAD_WITH_ALTERED_SEARCH_PATH);
  if (!lib || !folio_pdfium_bind(&g_api, lib, LookupProc)) return false;
  g_api.InitLibrary();
  g_pdfiumState = 1;
  return true;
}

class ThumbnailProvider final : public IInitializeWithStream, public IThumbnailProvider {
 public:
  ThumbnailProvider() { InterlockedIncrement(&g_objects); }

  // IUnknown
  IFACEMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (IsEqualIID(riid, IID_IUnknown) || IsEqualIID(riid, kIID_IInitializeWithStream)) {
      *ppv = static_cast<IInitializeWithStream*>(this);
    } else if (IsEqualIID(riid, kIID_IThumbnailProvider)) {
      *ppv = static_cast<IThumbnailProvider*>(this);
    } else {
      *ppv = nullptr;
      return E_NOINTERFACE;
    }
    AddRef();
    return S_OK;
  }
  IFACEMETHODIMP_(ULONG) AddRef() override { return InterlockedIncrement(&refs_); }
  IFACEMETHODIMP_(ULONG) Release() override {
    LONG r = InterlockedDecrement(&refs_);
    if (r == 0) delete this;
    return r;
  }

  // IInitializeWithStream: Explorer hands us a stream over the file. We keep it and let PDFium
  // read only the parts it needs (the index and page 1), so even a 1 GB textbook costs only a
  // few MB. Only if the stream can't report its size do we fall back to copying it into memory.
  IFACEMETHODIMP Initialize(IStream* stream, DWORD /*grfMode*/) override {
    if (!stream) return E_INVALIDARG;
    if (stream_ || data_) return HRESULT_FROM_WIN32(ERROR_ALREADY_INITIALIZED);
    STATSTG st = {};
    if (SUCCEEDED(stream->Stat(&st, STATFLAG_NONAME)) && st.cbSize.QuadPart > 0) {
      if (st.cbSize.QuadPart > 0xFFFFFFFFull) return HRESULT_FROM_WIN32(ERROR_FILE_TOO_LARGE);  // PDFium limit: 4 GB
      stream->AddRef();
      stream_ = stream;
      size_ = static_cast<unsigned long>(st.cbSize.QuadPart);
      return S_OK;
    }
    return ReadAll(stream);
  }

  // IThumbnailProvider: render page 1 to fit inside cx × cx.
  IFACEMETHODIMP GetThumbnail(UINT cx, HBITMAP* phbmp, WTS_ALPHATYPE* alpha) override {
    if (!phbmp || !alpha) return E_POINTER;
    *phbmp = nullptr;
    *alpha = WTSAT_UNKNOWN;
    if (!stream_ && !data_) return E_UNEXPECTED;
    if (cx == 0) return E_INVALIDARG;

    unsigned char* pixels = nullptr;
    int w = 0, h = 0, rc = FOLIO_ELOAD;
    EnterCriticalSection(&g_pdfiumLock);
    if (EnsurePdfium()) {
      rc = stream_ ? folio_render_first_page_stream(&g_api, size_, &ThumbnailProvider::ReadBlock, stream_,
                                                    static_cast<int>(cx), &pixels, &w, &h)
                   : folio_render_first_page(&g_api, data_, len_, static_cast<int>(cx), &pixels, &w, &h);
    }
    LeaveCriticalSection(&g_pdfiumLock);
    if (rc != FOLIO_OK) return E_FAIL;  // Explorer falls back to the normal file icon

    BITMAPINFO bi = {};
    bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bi.bmiHeader.biWidth = w;
    bi.bmiHeader.biHeight = -h;  // top-down rows
    bi.bmiHeader.biPlanes = 1;
    bi.bmiHeader.biBitCount = 32;
    bi.bmiHeader.biCompression = BI_RGB;
    void* bits = nullptr;
    HBITMAP bmp = CreateDIBSection(nullptr, &bi, DIB_RGB_COLORS, &bits, nullptr, 0);
    if (!bmp || !bits) { free(pixels); return E_OUTOFMEMORY; }
    CopyMemory(bits, pixels, static_cast<size_t>(w) * h * 4);  // BGRA, same layout as a 32-bpp DIB
    free(pixels);
    *phbmp = bmp;
    *alpha = WTSAT_RGB;
    return S_OK;
  }

 private:
  ~ThumbnailProvider() {
    if (stream_) stream_->Release();
    if (data_) HeapFree(GetProcessHeap(), 0, data_);
    InterlockedDecrement(&g_objects);
  }

  // PDFium's random-access callback: read `size` bytes at `pos` from the stream.
  static int ReadBlock(void* param, unsigned long pos, unsigned char* buf, unsigned long size) {
    IStream* s = static_cast<IStream*>(param);
    LARGE_INTEGER at;
    at.QuadPart = pos;
    if (FAILED(s->Seek(at, STREAM_SEEK_SET, nullptr))) return 0;
    unsigned long done = 0;
    while (done < size) {
      ULONG got = 0;
      HRESULT hr = s->Read(buf + done, size - done, &got);
      if (FAILED(hr) || got == 0) return 0;
      done += got;
    }
    return 1;
  }

  // Fallback for streams of unknown size: copy into memory (up to 512 MB).
  HRESULT ReadAll(IStream* stream) {
    size_t cap = 1 << 20, len = 0;
    BYTE* buf = static_cast<BYTE*>(HeapAlloc(GetProcessHeap(), 0, cap));
    if (!buf) return E_OUTOFMEMORY;
    for (;;) {
      if (len == cap) {
        if (cap >= kMaxPdfBytes) { HeapFree(GetProcessHeap(), 0, buf); return HRESULT_FROM_WIN32(ERROR_FILE_TOO_LARGE); }
        size_t next = cap * 2 > kMaxPdfBytes ? kMaxPdfBytes : cap * 2;
        BYTE* bigger = static_cast<BYTE*>(HeapReAlloc(GetProcessHeap(), 0, buf, next));
        if (!bigger) { HeapFree(GetProcessHeap(), 0, buf); return E_OUTOFMEMORY; }
        buf = bigger;
        cap = next;
      }
      ULONG want = static_cast<ULONG>((cap - len) > 0x40000000u ? 0x40000000u : (cap - len));
      ULONG got = 0;
      HRESULT hr = stream->Read(buf + len, want, &got);
      if (FAILED(hr)) { HeapFree(GetProcessHeap(), 0, buf); return hr; }
      len += got;
      if (got == 0 || hr == S_FALSE) break;
    }
    if (len == 0) { HeapFree(GetProcessHeap(), 0, buf); return E_FAIL; }
    data_ = buf;
    len_ = len;
    return S_OK;
  }

  LONG refs_ = 1;
  IStream* stream_ = nullptr;  // streaming mode (normal case)
  unsigned long size_ = 0;
  BYTE* data_ = nullptr;       // memory mode (fallback)
  size_t len_ = 0;
};

class ClassFactory final : public IClassFactory {
 public:
  IFACEMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (IsEqualIID(riid, IID_IUnknown) || IsEqualIID(riid, IID_IClassFactory)) {
      *ppv = static_cast<IClassFactory*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  IFACEMETHODIMP_(ULONG) AddRef() override { return 2; }  // static object
  IFACEMETHODIMP_(ULONG) Release() override { return 1; }
  IFACEMETHODIMP CreateInstance(IUnknown* outer, REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    *ppv = nullptr;
    if (outer) return CLASS_E_NOAGGREGATION;
    ThumbnailProvider* p = new (std::nothrow) ThumbnailProvider();
    if (!p) return E_OUTOFMEMORY;
    HRESULT hr = p->QueryInterface(riid, ppv);
    p->Release();
    return hr;
  }
  IFACEMETHODIMP LockServer(BOOL lock) override {
    if (lock) InterlockedIncrement(&g_locks); else InterlockedDecrement(&g_locks);
    return S_OK;
  }
};
static ClassFactory g_factory;

// ---- registry helpers for regsvr32 (per-user) ----
static bool SetValue(HKEY root, const wchar_t* subkey, const wchar_t* name, const wchar_t* value) {
  HKEY k;
  if (RegCreateKeyExW(root, subkey, 0, nullptr, 0, KEY_SET_VALUE, nullptr, &k, nullptr) != ERROR_SUCCESS) return false;
  LONG r = RegSetValueExW(k, name, 0, REG_SZ, reinterpret_cast<const BYTE*>(value),
                          static_cast<DWORD>((wcslen(value) + 1) * sizeof(wchar_t)));
  RegCloseKey(k);
  return r == ERROR_SUCCESS;
}

extern "C" {

BOOL WINAPI DllMain(HINSTANCE inst, DWORD reason, LPVOID) {
  if (reason == DLL_PROCESS_ATTACH) {
    g_module = inst;
    DisableThreadLibraryCalls(inst);
    InitializeCriticalSection(&g_pdfiumLock);
  }
  return TRUE;
}

HRESULT WINAPI DllGetClassObject(REFCLSID clsid, REFIID riid, void** ppv) {
  if (!ppv) return E_POINTER;
  *ppv = nullptr;
  if (!IsEqualCLSID(clsid, kClsid)) return CLASS_E_CLASSNOTAVAILABLE;
  return g_factory.QueryInterface(riid, ppv);
}

HRESULT WINAPI DllCanUnloadNow() {
  // Stay loaded once PDFium is initialised: it keeps global state.
  return (g_objects == 0 && g_locks == 0 && g_pdfiumState == 0) ? S_OK : S_FALSE;
}

HRESULT WINAPI DllRegisterServer() {
  wchar_t dll[MAX_PATH];
  DWORD n = GetModuleFileNameW(g_module, dll, MAX_PATH);
  if (n == 0 || n >= MAX_PATH) return E_FAIL;
  wchar_t key[256];
  wsprintfW(key, L"Software\\Classes\\CLSID\\%s", kClsidStr);
  bool ok = SetValue(HKEY_CURRENT_USER, key, nullptr, L"Folio Reader PDF Thumbnail Handler");
  wsprintfW(key, L"Software\\Classes\\CLSID\\%s\\InprocServer32", kClsidStr);
  ok = ok && SetValue(HKEY_CURRENT_USER, key, nullptr, dll) &&
       SetValue(HKEY_CURRENT_USER, key, L"ThreadingModel", L"Apartment");
  wsprintfW(key, L"Software\\Classes\\.pdf\\ShellEx\\%s", kThumbShellEx);
  ok = ok && SetValue(HKEY_CURRENT_USER, key, nullptr, kClsidStr);
  return ok ? S_OK : E_ACCESSDENIED;
}

HRESULT WINAPI DllUnregisterServer() {
  wchar_t key[256];
  wsprintfW(key, L"Software\\Classes\\.pdf\\ShellEx\\%s", kThumbShellEx);
  RegDeleteTreeW(HKEY_CURRENT_USER, key);
  wsprintfW(key, L"Software\\Classes\\CLSID\\%s", kClsidStr);
  RegDeleteTreeW(HKEY_CURRENT_USER, key);
  return S_OK;
}

}  // extern "C"
