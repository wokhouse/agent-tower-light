"""Format local Markdown paragraphs. Leave commands and numbered procedures unchanged."""
from pathlib import Path
import re
for n in ('BRINGUP.md','EVIDENCE.md'):
    p=Path(n); lines=[]; code=False
    for line in p.read_text().splitlines():
        line=line.replace('Before wider use, qualify the 4.40 V preconfiguration reference corner, configured voltage range, cable loss, thermal equilibrium in the enclosure, USB signal quality, and ESD.', 'Before wider use, qualify the 4.40 V preconfiguration reference corner and the configured voltage range. Check cable loss, enclosure temperature, USB signal quality, and ESD.').replace('Assuming room-temperature copper, the model gives 46.0 mV and 5.63 mW at 35 µm, or 89.4 mV and 10.94 mW at 18 µm.', 'At room temperature, the model gives 46.0 mV and 5.63 mW with 35 µm copper. With 18 µm copper it gives 89.4 mV and 10.94 mW.')
        if line.startswith('```'):code=not code
        if code or not line or line.startswith(('#','```')) or re.match(r'\d+\. ',line):lines.append(line);continue
        sentences=re.split(r'(?<=\.) (?=\S)',line); lines.append('\n\n'.join(' '.join(sentences[i:i+3]) for i in range(0,len(sentences),3)))
    p.write_text('\n'.join(lines)+'\n')
