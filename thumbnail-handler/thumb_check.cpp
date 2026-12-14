// FolioThumbCheck — diagnoses why Explorer isn't showing Folio Reader's PDF thumbnails.
// Usage: drag a PDF onto FolioThumbCheck.exe (or run it and pick a PDF).
// Writes a report to the console and to FolioThumbCheck.txt on the Desktop, and saves the
// thumbnail it rendered (if any) as folio-thumb-test.bmp on the Desktop.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <commdlg.h>
#include <shlobj.h>
#include <shobjidl.h>
#include <shlwapi.h>
#include <thumbcache.h>
#include <stdarg.h>
#include <stdio.h>
#include <string>

#include "thumb_core.h"

static const CLSID kClsid = {0x36dc0a6e, 0x5be7, 0x4fca, {0x96, 0x30, 0x99, 0xef, 0x00, 0xb3, 0x66, 0x84}};
static const IID kIID_TP = {0xe357fccd, 0xa995, 0x4576, {0xb0, 0x1f, 0x23, 0x46, 0x30, 0x15, 0x4e, 0x96}};
static const IID kIID_IWS = {0xb824b49d, 0x22ac, 0x4161, {0xac, 0x8a, 0x99, 0x16, 0xe8, 0xfa, 0x3f, 0x7f}};
static const CLSID kCLSID_LocalThumbnailCache = {0x50ef4544, 0xac9f, 0x4a8e, {0xb2, 0x1b, 0x8a, 0x26, 0x18, 0x0d, 0xb1, 0x3f}};
static const IID kIID_IThumbnailCache = {0xf676c15d, 0x596a, 0x4ce2, {0x82, 0x34, 0x33, 0x99, 0x6f, 0x44, 0x5d, 0xb1}};
static const IID kIID_IShellItemImageFactory = {0xbcc18b79, 0xba16, 0x442f, {0x80, 0xc4, 0x8a, 0x59, 0xc3, 0x0c, 0x46, 0x3b}};
static const wchar_t kClsidStr[] = L"{36DC0A6E-5BE7-4FCA-9630-99EF00B36684}";
static const wchar_t kThumbKey[] = L"{E357FCCD-A995-4576-B01F-234630154E96}";

static std::wstring g_report;
static void out(const wchar_t* fmt, ...) {
  wchar_t buf[2048];
  va_list ap;
  va_start(ap, fmt);
  _vsnwprintf(buf, 2047, fmt, ap);
  buf[2047] = 0;
  va_end(ap);
  g_report += buf;
  g_report += L"\r\n";
  DWORD w;
  HANDLE con = GetStdHandle(STD_OUTPUT_HANDLE);
  if (!WriteConsoleW(con, buf, (DWORD)wcslen(buf), &w, nullptr)) fputws(buf, stdout);
  WriteConsoleW(con, L"\r\n", 2, &w, nullptr);
}

static std::wstring regStr(HKEY root, const std::wstring& key, const wchar_t* name = nullptr) {
  wchar_t buf[1024];
  DWORD size = sizeof(buf);
  if (RegGetValueW(root, key.c_str(), name, RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ, nullptr, buf, &size) == ERROR_SUCCESS) return buf;
  return L"";
}
static DWORD regDword(HKEY root, const std::wstring& key, const wchar_t* name, DWORD def) {
  DWORD v = 0, size = sizeof(v);
  if (RegGetValueW(root, key.c_str(), name, RRF_RT_REG_DWORD, nullptr, &v, &size) == ERROR_SUCCESS) return v;
  return def;
}
static const wchar_t* show(const std::wstring& s) { return s.empty() ? L"(not set)" : s.c_str(); }

static std::wstring desktopFile(const wchar_t* name) {
  wchar_t* p = nullptr;
  std::wstring r;
  if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_Desktop, 0, nullptr, &p))) r = p;
  CoTaskMemFree(p);
  return r + L"\\" + name;
}

static bool saveBmp(HBITMAP bmp, const std::wstring& path) {
  BITMAP bm = {};
  if (!GetObjectW(bmp, sizeof(bm), &bm)) return false;
  BITMAPINFOHEADER bi = {sizeof(bi), bm.bmWidth, -bm.bmHeight, 1, 32, BI_RGB, 0, 0, 0, 0, 0};
  DWORD n = (DWORD)bm.bmWidth * bm.bmHeight * 4;
  BYTE* px = (BYTE*)malloc(n);
  HDC dc = GetDC(nullptr);
  int ok = GetDIBits(dc, bmp, 0, bm.bmHeight, px, (BITMAPINFO*)&bi, DIB_RGB_COLORS);
  ReleaseDC(nullptr, dc);
  BITMAPFILEHEADER fh = {0x4D42, (DWORD)(sizeof(fh) + sizeof(bi) + n), 0, 0, (DWORD)(sizeof(fh) + sizeof(bi))};
  HANDLE f = CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, 0, nullptr);
  DWORD w = 0;
  bool good = ok && f != INVALID_HANDLE_VALUE && WriteFile(f, &fh, sizeof(fh), &w, nullptr) &&
              WriteFile(f, &bi, sizeof(bi), &w, nullptr) && WriteFile(f, px, n, &w, nullptr);
  if (f != INVALID_HANDLE_VALUE) CloseHandle(f);
  free(px);
  return good;
}

static void* lookup(void* h, const char* n) { return (void*)GetProcAddress((HMODULE)h, n); }

static int FileBlock(void* param, unsigned long pos, unsigned char* buf, unsigned long size) {
  HANDLE f = (HANDLE)param;
  LARGE_INTEGER at;
  at.QuadPart = pos;
  if (!SetFilePointerEx(f, at, nullptr, FILE_BEGIN)) return 0;
  DWORD got = 0;
  return ReadFile(f, buf, size, &got, nullptr) && got == size;
}

int wmain(int argc, wchar_t** argv) {
  CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
  out(L"Folio Reader thumbnail check 1.2");
  OSVERSIONINFOW os = {sizeof(os)};
  typedef LONG(WINAPI * RtlGetVersionFn)(OSVERSIONINFOW*);
  if (auto f = (RtlGetVersionFn)GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "RtlGetVersion")) f(&os);
  out(L"Windows %lu.%lu build %lu", os.dwMajorVersion, os.dwMinorVersion, os.dwBuildNumber);

  // ---- PDF to test ----
  wchar_t pdf[MAX_PATH * 4] = L"";
  if (argc > 1) {
    lstrcpynW(pdf, argv[1], MAX_PATH * 4);
  } else {
    OPENFILENAMEW ofn = {sizeof(ofn)};
    ofn.lpstrFilter = L"PDF files\0*.pdf\0";
    ofn.lpstrFile = pdf;
    ofn.nMaxFile = MAX_PATH * 4;
    ofn.lpstrTitle = L"Pick a PDF that shows a plain icon in Explorer";
    ofn.Flags = OFN_FILEMUSTEXIST;
    if (!GetOpenFileNameW(&ofn)) { out(L"No PDF chosen."); }
  }
  out(L"PDF: %ls", pdf[0] ? pdf : L"(none)");

  // ---- 1. Explorer settings ----
  out(L"");
  out(L"[1] Explorer settings");
  const wchar_t* adv = L"Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced";
  DWORD iconsOnly = regDword(HKEY_CURRENT_USER, adv, L"IconsOnly", 0);
  out(L"  'Always show icons, never thumbnails': %ls", iconsOnly ? L"ON  <-- this turns ALL thumbnails off" : L"off (good)");
  DWORD polU = regDword(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer", L"DisableThumbnails", 0);
  DWORD polM = regDword(HKEY_LOCAL_MACHINE, L"Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer", L"DisableThumbnails", 0);
  out(L"  Thumbnails disabled by policy: %ls", (polU || polM) ? L"YES  <-- set by an administrator or policy" : L"no (good)");

  // ---- 2. Which handler Windows will use for .pdf ----
  out(L"");
  out(L"[2] PDF thumbnail registration");
  std::wstring progId = regStr(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.pdf\\UserChoiceLatest\\ProgId", L"ProgId");
  if (progId.empty()) progId = regStr(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.pdf\\UserChoice", L"ProgId");
  out(L"  Default PDF app (ProgId): %ls", show(progId));
  std::wstring viaProgId = progId.empty() ? L"" : regStr(HKEY_CLASSES_ROOT, progId + L"\\ShellEx\\" + kThumbKey);
  std::wstring viaExt = regStr(HKEY_CLASSES_ROOT, std::wstring(L".pdf\\ShellEx\\") + kThumbKey);
  std::wstring viaSfa = regStr(HKEY_CLASSES_ROOT, std::wstring(L"SystemFileAssociations\\.pdf\\ShellEx\\") + kThumbKey);
  out(L"  Thumbnail handler on the default app's ProgId: %ls", show(viaProgId));
  out(L"  Thumbnail handler on .pdf:                     %ls", show(viaExt));
  out(L"  Thumbnail handler on SystemFileAssociations:   %ls", show(viaSfa));
  std::wstring winner = !viaProgId.empty() ? viaProgId : (!viaExt.empty() ? viaExt : viaSfa);
  if (winner.empty()) out(L"  => No thumbnail handler is registered for PDFs.");
  else if (lstrcmpiW(winner.c_str(), kClsidStr) == 0) out(L"  => Folio Reader's handler is the one Windows should use (good).");
  else out(L"  => Another program's handler %ls is registered first  <-- Folio's is not used", winner.c_str());
  std::wstring dll = regStr(HKEY_CLASSES_ROOT, std::wstring(L"CLSID\\") + kClsidStr + L"\\InprocServer32");
  out(L"  Folio handler DLL: %ls", show(dll));
  bool dllExists = !dll.empty() && GetFileAttributesW(dll.c_str()) != INVALID_FILE_ATTRIBUTES;
  if (!dll.empty()) out(L"    file exists: %ls", dllExists ? L"yes" : L"NO  <-- reinstall Folio Reader");
  if (dll.empty()) {
    std::wstring wow = regStr(HKEY_CURRENT_USER, std::wstring(L"Software\\Classes\\Wow6432Node\\CLSID\\") + kClsidStr + L"\\InprocServer32");
    if (!wow.empty()) out(L"    Found only in the 32-bit registry (Wow6432Node)  <-- installer 1.0.8 bug; fixed in 1.0.9");
  }
  for (HKEY root : {HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE}) {
    std::wstring blocked = regStr(root, L"Software\\Microsoft\\Windows\\CurrentVersion\\Shell Extensions\\Blocked", kClsidStr);
    DWORD t = 0;
    if (RegGetValueW(root, L"Software\\Microsoft\\Windows\\CurrentVersion\\Shell Extensions\\Blocked", kClsidStr, RRF_RT_ANY, &t, nullptr, nullptr) == ERROR_SUCCESS)
      out(L"  Handler is BLOCKED in %ls Shell Extensions\\Blocked", root == HKEY_CURRENT_USER ? L"HKCU" : L"HKLM");
    (void)blocked;
  }

  if (!pdf[0]) goto finish;
  {
    // ---- 3. The file itself ----
    out(L"");
    out(L"[3] The PDF file");
    DWORD attr = GetFileAttributesW(pdf);
    if (attr == INVALID_FILE_ATTRIBUTES) { out(L"  Cannot read the file (error %lu)", GetLastError()); goto finish; }
    bool cloud = (attr & (FILE_ATTRIBUTE_OFFLINE | 0x00400000 /*RECALL_ON_DATA_ACCESS*/ | 0x00040000 /*RECALL_ON_OPEN*/)) != 0;
    out(L"  Online-only (OneDrive / cloud) file: %ls", cloud ? L"YES  <-- Windows doesn't make thumbnails for these" : L"no");
    out(L"  Path is on: %ls", PathIsNetworkPathW(pdf) ? L"a network drive" : L"this PC");

    // ---- 4. Folio's handler, called directly ----
    out(L"");
    out(L"[4] Folio handler called directly (like Explorer does)");
    IInitializeWithStream* iws = nullptr;
    HRESULT hr = CoCreateInstance(kClsid, nullptr, CLSCTX_INPROC_SERVER, kIID_IWS, (void**)&iws);
    out(L"  Create handler: hr=0x%08lX %ls", hr, SUCCEEDED(hr) ? L"(ok)" : L"<-- not registered or DLL failed to load");
    if (SUCCEEDED(hr)) {
      IStream* st = nullptr;
      hr = SHCreateStreamOnFileEx(pdf, STGM_READ | STGM_SHARE_DENY_NONE, 0, FALSE, nullptr, &st);
      if (SUCCEEDED(hr)) hr = iws->Initialize(st, STGM_READ);
      out(L"  Read PDF: hr=0x%08lX", hr);
      IThumbnailProvider* tp = nullptr;
      if (SUCCEEDED(hr)) hr = iws->QueryInterface(kIID_TP, (void**)&tp);
      HBITMAP bmp = nullptr;
      WTS_ALPHATYPE at;
      if (SUCCEEDED(hr)) hr = tp->GetThumbnail(256, &bmp, &at);
      BITMAP bm = {};
      if (bmp) GetObjectW(bmp, sizeof(bm), &bm);
      out(L"  Render page 1: hr=0x%08lX  size=%ldx%ld %ls", hr, bm.bmWidth, bm.bmHeight, SUCCEEDED(hr) ? L"(ok)" : L"<-- handler failed");
      if (bmp) {
        std::wstring p = desktopFile(L"folio-thumb-test.bmp");
        out(L"  Saved what it drew to: %ls", saveBmp(bmp, p) ? p.c_str() : L"(could not save)");
        DeleteObject(bmp);
      }
      if (tp) tp->Release();
      if (st) st->Release();
      iws->Release();
    }

    // ---- 5. If that failed: is it PDFium? ----
    if (dllExists) {
      std::wstring pdfiumPath = dll.substr(0, dll.find_last_of(L'\\') + 1) + L"pdfium.dll";
      HMODULE lib = LoadLibraryExW(pdfiumPath.c_str(), nullptr, LOAD_WITH_ALTERED_SEARCH_PATH);
      out(L"");
      out(L"[5] PDF engine (pdfium.dll): %ls", lib ? L"loads (ok)" : L"FAILED to load");
      if (!lib) out(L"  LoadLibrary error %lu for %ls", GetLastError(), pdfiumPath.c_str());
      PdfiumApi api;
      if (lib && folio_pdfium_bind(&api, lib, lookup)) {
        api.InitLibrary();
        HANDLE f = CreateFileW(pdf, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, 0, nullptr);
        LARGE_INTEGER sz = {};
        if (f != INVALID_HANDLE_VALUE && GetFileSizeEx(f, &sz)) {
          out(L"  File size: %.1f MB", sz.QuadPart / 1048576.0);
          if (sz.QuadPart > 0 && sz.QuadPart <= 0xFFFFFFFFll) {
            unsigned char* px = nullptr;
            int w = 0, h = 0;
            DWORD t0 = GetTickCount();
            int rc = folio_render_first_page_stream(&api, (unsigned long)sz.QuadPart, FileBlock, f, 256, &px, &w, &h);
            out(L"  Direct render (streaming): %ls (code %d, PDFium error %lu) %dx%d in %lu ms", rc == FOLIO_OK ? L"ok" : L"FAILED",
                rc, api.GetLastError(), w, h, GetTickCount() - t0);
            free(px);
          } else {
            out(L"  File is larger than 4 GB, which PDFium can't open.");
          }
        }
        if (f != INVALID_HANDLE_VALUE) CloseHandle(f);
      }
    }

    // ---- 6. Ask Windows itself for the thumbnail (Explorer's real path) ----
    out(L"");
    out(L"[6] Windows' own thumbnail request (what Explorer does)");
    IShellItem* item = nullptr;
    hr = SHCreateItemFromParsingName(pdf, nullptr, IID_IShellItem, (void**)&item);
    if (SUCCEEDED(hr)) {
      IThumbnailCache* cache = nullptr;
      hr = CoCreateInstance(kCLSID_LocalThumbnailCache, nullptr, CLSCTX_INPROC_SERVER, kIID_IThumbnailCache, (void**)&cache);
      if (SUCCEEDED(hr)) {
        ISharedBitmap* sb = nullptr;
        WTS_CACHEFLAGS cf = WTS_DEFAULT;
        hr = cache->GetThumbnail(item, 256, (WTS_FLAGS)(WTS_EXTRACT | WTS_FORCEEXTRACTION), &sb, &cf, nullptr);
        out(L"  Fresh thumbnail from Windows: hr=0x%08lX %ls", hr,
            SUCCEEDED(hr) ? L"(ok - Windows CAN make it; clear the thumbnail cache / restart Explorer)" : L"<-- Windows could not make a thumbnail");
        if (sb) sb->Release();
        cache->Release();
      } else {
        out(L"  Thumbnail cache unavailable: hr=0x%08lX", hr);
      }
      IShellItemImageFactory* f = nullptr;
      if (SUCCEEDED(item->QueryInterface(kIID_IShellItemImageFactory, (void**)&f))) {
        HBITMAP b = nullptr;
        SIZE s = {256, 256};
        HRESULT h2 = f->GetImage(s, SIIGBF_THUMBNAILONLY, &b);
        out(L"  Thumbnail Explorer would show (may be cached): hr=0x%08lX", h2);
        if (b) DeleteObject(b);
        f->Release();
      }
      item->Release();
    } else {
      out(L"  Could not open the file as a shell item: hr=0x%08lX", hr);
    }
  }

finish:
  {
    std::wstring path = desktopFile(L"FolioThumbCheck.txt");
    int n = WideCharToMultiByte(CP_UTF8, 0, g_report.c_str(), (int)g_report.size(), nullptr, 0, nullptr, nullptr);
    std::string utf8(n, '\0');
    WideCharToMultiByte(CP_UTF8, 0, g_report.c_str(), (int)g_report.size(), &utf8[0], n, nullptr, nullptr);
    HANDLE f = CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, 0, nullptr);
    DWORD w;
    if (f != INVALID_HANDLE_VALUE) {
      WriteFile(f, "\xEF\xBB\xBF", 3, &w, nullptr);
      WriteFile(f, utf8.data(), (DWORD)utf8.size(), &w, nullptr);
      CloseHandle(f);
      out(L"");
      out(L"Report saved to %ls", path.c_str());
    }
    out(L"Press Enter to close.");
    getwchar();
  }
  CoUninitialize();
  return 0;
}
