"""Build the local-use firmware kit. Exclude historical binaries and manufacturing files."""
from hashlib import sha256
from pathlib import Path
from zipfile import ZipFile,ZIP_DEFLATED
files=[Path(s) for s in ('BRINGUP.md','EVIDENCE.md','audit_inputs.py','copper.py','check.py','trace.c','pack.py','pilot-16MHz.bin')]
files+=list(Path('firmware/usb').glob('*'))
files+=[p for p in Path('firmware').iterdir() if p.suffix in {'.c','.h','.py','.sh','.hex'}]
files+=[Path('logs')/n for n in ('inputs.log','copper.log','rounded.log','rounded-host.log','full-original.log','target.log','rebuild.log','host.log','pty.log','source.sha256','linked.log')]
files=sorted(files); assert all(p.is_file() for p in files)
manifest=''.join(f'{sha256(p.read_bytes()).hexdigest()}  {p}\n' for p in files); Path('SHA256SUMS').write_text(manifest); files.append(Path('SHA256SUMS'))
out=Path('local-pilot-16MHz.zip')
with ZipFile(out,'w',ZIP_DEFLATED) as z:
    for p in files: z.write(p)
with ZipFile(out) as z:
    assert z.testzip() is None and z.namelist()==list(map(str,files)); assert all(z.read(str(p))==p.read_bytes() for p in files)
print(len(files),'files verified;',sha256(out.read_bytes()).hexdigest(),out)
