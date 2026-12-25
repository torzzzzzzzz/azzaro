// Stamps the Windows exe with AZZARO's name, version and icon so Task Manager shows "AZZARO" instead of "Electron".
import * as PELibrary from 'pe-library';
import * as ResEdit from 'resedit';
import fs from 'fs';
const [exePath, icoPath, version] = process.argv.slice(2);
const exe = PELibrary.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
const res = PELibrary.NtExecutableResource.from(exe);
const vi = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
const v = vi.length ? vi[0] : ResEdit.Resource.VersionInfo.createEmpty();
const [a, b, c] = version.split('.').map(Number);
v.setFileVersion(a, b, c, 0, 1033); v.setProductVersion(a, b, c, 0, 1033);
const langs = v.getAllLanguagesForStringValues(); const targets = langs.length ? langs : [{ lang: 1033, codepage: 1200 }];
for (const l of targets) {
  v.setStringValues(l, { FileDescription: 'AZZARO', ProductName: 'AZZARO', InternalName: 'AZZARO', OriginalFilename: 'AZZARO.exe', CompanyName: 'torz', LegalCopyright: 'Personal app', FileVersion: version, ProductVersion: version });
}
v.outputToResourceEntries(res.entries);
const ico = ResEdit.Data.IconFile.from(fs.readFileSync(icoPath));
const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
const gid = groups.length ? groups[0].id : 1, glang = groups.length ? groups[0].lang : 1033;
ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, gid, glang, ico.icons.map(i => i.data));
res.outputResource(exe);
fs.writeFileSync(exePath, Buffer.from(exe.generate()));
const check = ResEdit.Resource.VersionInfo.fromEntries(PELibrary.NtExecutableResource.from(PELibrary.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true })).entries)[0];
console.log('stamped', JSON.stringify(check.getStringValues(targets[0])));
