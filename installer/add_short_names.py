"""Write 8.3 short names into an MSI built by wixl (which ignores ShortName attributes).

Windows Installer expects names that aren't valid 8.3 to be stored as "SHORT~1.EXT|Long Name.ext"
in the File, Directory and Shortcut tables.
Usage: python3 add_short_names.py files.wxs folio-reader.wxs package.msi
"""
import subprocess, sys, xml.etree.ElementTree as ET

ns = {'w': 'http://schemas.microsoft.com/wix/2006/wi'}
updates = []
for wxs in sys.argv[1:-1]:
    root = ET.parse(wxs).getroot()
    for el in root.iter():
        tag = el.tag.split('}')[1]
        short, name, ident = el.get('ShortName'), el.get('Name'), el.get('Id')
        if not short or not name:
            continue
        value = f'{short}|{name}'.replace("'", "''")
        if tag == 'File':
            updates.append(f"UPDATE `File` SET `FileName` = '{value}' WHERE `File` = '{ident}'")
        elif tag == 'Directory':
            updates.append(f"UPDATE `Directory` SET `DefaultDir` = '{value}' WHERE `Directory` = '{ident}'")
        elif tag == 'Shortcut':
            updates.append(f"UPDATE `Shortcut` SET `Name` = '{value}' WHERE `Shortcut` = '{ident}'")
msi = sys.argv[-1]
for i in range(0, len(updates), 40):
    args = ['msibuild', msi]
    for q in updates[i:i + 40]:
        args += ['-q', q]
    subprocess.run(args, check=True)
print(f'applied {len(updates)} short names to {msi}')
