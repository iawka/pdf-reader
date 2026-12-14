"""Generate files.wxs (WiX component list) from the packaged win-unpacked folder."""
import hashlib, os, re, sys
from xml.sax.saxutils import quoteattr
src = sys.argv[1]
out, comps = [], []
VALID83 = re.compile(r'^[A-Z0-9_\-$~!#%&{}()@^`]{1,8}(\.[A-Z0-9_\-$~!#%&{}()@^`]{1,3})?$')
used = {}  # per-directory set of short names

def short_name(rel_dir, name):
    """Windows Installer needs an 8.3 short name alongside any long file name."""
    if VALID83.match(name):
        return None
    taken = used.setdefault(rel_dir, set())
    stem, dot, ext = name.rpartition('.') if '.' in name else (name, '', '')
    clean = lambda t: re.sub(r'[^A-Z0-9_]', '', t.upper())
    stem, ext = clean(stem) or 'FILE', clean(ext)[:3]
    for n in range(1, 10000):
        tail = f'~{n}'
        cand = stem[: 8 - len(tail)] + tail + (f'.{ext}' if ext else '')
        if cand not in taken:
            taken.add(cand)
            return cand
    raise RuntimeError('ran out of short names')
uid = lambda p, k: k + hashlib.md5(p.encode()).hexdigest().upper()[:24]
def walk(rel, depth):
    full = os.path.join(src, rel)
    pad = '  ' * depth
    for name in sorted(os.listdir(full)):
        r = os.path.join(rel, name) if rel else name
        p = os.path.join(src, r)
        if os.path.isdir(p):
            sn = short_name(rel, name)
            short = f' ShortName="{sn}"' if sn else ''
            out.append(f'{pad}<Directory Id="{uid(r, "d")}" Name={quoteattr(name)}{short}>')
            walk(r, depth + 1)
            out.append(f'{pad}</Directory>')
        else:
            cid = uid(r, 'c')
            fid = 'MainExe' if r == 'Folio Reader.exe' else uid(r, 'f')
            comps.append(cid)
            sn = short_name(rel, name)
            short = f' ShortName="{sn}"' if sn else ''
            out.append(f'{pad}<Component Id="{cid}" Guid="*" Win64="yes"><File Id="{fid}" Name={quoteattr(name)}{short} KeyPath="yes" Source={quoteattr("$(var.SourceDir)/" + r.replace(os.sep, "/"))}/></Component>')
walk('', 3)
print('<?xml version="1.0" encoding="utf-8"?>\n<Wix xmlns="http://schemas.microsoft.com/wix/2006/wi">\n  <Fragment>\n    <DirectoryRef Id="INSTALLDIR">')
print('\n'.join(out))
print('    </DirectoryRef>\n    <ComponentGroup Id="AppFiles">')
print('\n'.join(f'      <ComponentRef Id="{c}"/>' for c in comps))
print('    </ComponentGroup>\n  </Fragment>\n</Wix>')
