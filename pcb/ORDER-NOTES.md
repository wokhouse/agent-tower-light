# Five singles — order worksheet, not an order

Bare board: eligible for a prototype after artwork approval and factory-file review. Assembled board: **do not pay yet**. See the process acceptance note below. No upload, account access, quotation, cart, contact or reservation took place.

## Select these options

| Field | Selection or acceptance check |
|---|---|
| PCB type / material | Rigid standard FR-4, 2 layers, standard stack. One design. |
| Dimensions / quantity | 16.0 × 134.6 mm finished, 1.6 mm thick, 5 boards. Delivery Format: Single PCB. Do not select a five-up customer panel. |
| Copper / color / finish | 1 oz outer copper, green solder mask both faces, white silkscreen both faces, LeadFree HASL. Not leaded HASL or ENIG. |
| Vias / special features | Tented vias per mask files, Ø0.30 mm via drill. No via fill, castellations, edge plating, gold fingers, impedance service or V-cut. |
| PCB review | Confirm Production File: Yes. Require electrical test. Keep added order marks off product artwork. Confirm any charge for mark removal before payment. |
| Bare boards only | PCB Assembly: No. No assembly tooling or separate stencil. This is a separate purchase decision, not a fallback for an assembled order. |
| Assembled pilot, after acceptance | PCB Assembly: Yes. PCBA Type: Economic. Assembly Side: Top. PCBA Qty: 5, not the minimum 2. Lead-free solder and no-clean paste. No wash. |
| Tooling / delivery | Tooling holes: Added by JLCPCB. Factory rails and fiducials on removable material only. Require five separated boards. Confirm the separation option and any fee. Do not select V-cut or authorize holes in the product. |
| Assembly files | Use only the approved factory Gerber ZIP, corrected BOM.csv and corrected CPL.csv. Never use the outer review ZIP or the raw placement export. Keep mm, top view and the original coordinate origin. |
| Options to decline | No substitutions, unpopulated positions, partial assembly, separate stencil, programming, coating, wash, hand assembly or Standard upgrade. Stop on an unavailable option or extra charge. |

JLC's terms §5.4 do not guarantee lead-free assembly from a lead-free board finish alone. Confirm the paste alloy separately. JLC uses no-clean paste and no wash by default (§4.3). Its terms allow omitted parts or fewer boards with a refund (§§4.1–2, 5.2). A remark cannot override those terms. If five fully populated boards without an unapproved change are essential, obtain explicit acceptance before payment. Do not treat five ordered as five guaranteed working units.

## Live JLC assembly-code snapshot

Observed Dec 4, 2026, 23:22:25–23:22:31 PST (Dec 5, 07:22:25–31 UTC). Read-only public [JLC part detail GET](https://cart.jlcpcb.com/shoppingCart/smtGood/getComponentDetail?componentCode=C113159): replace only `componentCode` to repeat. Stock is the response's `stockCount`, not LCSC stock, presale stock or a reservation. All 14 exact manufacturer numbers matched. Each returned `componentStatus=yes`, `componentProductType=0` (Economic and Standard), `assemblyProcess=SMT`, `assemblyMode=smtWeld`. None flagged a fixture, special audit or X-ray.

Min = `leastNumber` (small-order charge threshold). Patch = `leastPatchNumber` (placement minimum). Loss = `lossNumber` (extra pieces). For five single-sided boards, plan the greater of patch minimum and fitted count plus loss. This allowance is not a charge or a promise of spare parts. MSL is the catalog moisture sensitivity level, not an override of a maker's reel label. A dash means unknown.

| Exact JLC code | Exact maker number | Refs | Class | Stock | Fit ×5 | Min | Patch | Loss | Plan | MSL |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---|
| C111292 | CH552G | U1 | Extended | 6368 | 5 | 1 | 0 | 0 | 5 | 3 |
| C113159 | PKLCS1212E4001-R1 | BZ1 | Extended | 2456 | 5 | 1 | 0 | 0 | 5 | 1 |
| C14663 | CC0603KRX7R9BB104 | C1,C2,C4,C5,C6,C7 | Basic | 34031256 | 30 | 20 | 20 | 15 | 45 | 1 |
| C15127 | AO3401A | Q1 | Basic | 1330664 | 5 | 5 | 5 | 4 | 9 | 1 |
| C19666 | CL10A475KO8NNNC | C3 | Basic | 3590068 | 5 | 20 | 20 | 10 | 20 | 1 |
| C22843 | 0603WAF1501T5E | R6,R7,R9 | Basic | 2080069 | 15 | 20 | 20 | 10 | 25 | — |
| C23179 | 0603WAF4700T5E | R1 | Basic | 4580033 | 5 | 20 | 20 | 10 | 20 | — |
| C23186 | 0603WAF5101T5E | R2,R3 | Basic | 15271826 | 10 | 20 | 20 | 10 | 20 | — |
| C23228 | 0603WAF6800T5E | R5 | Basic | 1349058 | 5 | 20 | 20 | 10 | 20 | — |
| C25804 | 0603WAF1002T5E | R4,R8 | Basic | 50209223 | 10 | 20 | 20 | 10 | 20 | — |
| C3020560 | USB4105-GF-A | J1 | Extended | 1549 | 5 | 1 | 0 | 0 | 5 | 1 |
| C5181320 | SKC6812RGBW-BW | D1,D2,D3 | Extended | 1736 | 15 | 5 | 5 | 0 | 15 | 3 (maker: 5a) |
| C7519 | USBLC6-2SC6 | U2 | Extended | 4243 | 5 | 5 | 5 | 2 | 7 | 1 |
| C778128 | GT-TC024C-H0060-L1 | S1 | Extended | 4890 | 5 | 5 | 5 | 4 | 9 | — |

25 unique references per board, all top. Five boards require 125 placements. All codes cover the 225-piece planning total. TP1–TP3 are bare probe lands. Eight codes are Basic. The six `expand` codes each showed **Extended** on the public part page, not Preferred Extended. Only J1 listed a special fee ($0.03/piece). Economic charges Extended feeders by distinct code, not by placement. Basic and Preferred Extended are fee-exempt. See [JLC class definitions](https://jlcpcb.com/help/article/pcb-assembly-faqs) and [current fee categories](https://jlcpcb.com/help/article/pcb-assembly-price). Recheck all matches, quantities and fees before release.

## Paste into PCB remarks

“Five separate finished boards, 16.0 × 134.6 × 1.6 mm. Retain the rounded profile. Confirm four unplated 1.80 × 3.60 mm tie slots from the NPTH drill. At J1 retain two Ø0.65 mm unplated locators and four plated shell slots: two 0.60 × 1.40 and two 0.60 × 1.70 mm. Top copper gaps at the locator walls are 0.209889 mm left and 0.205 mm right. Confirm unchanged copper and finished fit to GCT USB4105 drawing B4. No pad clipping, hole shifts, product tooling holes or legend edits without approval. Please return production files for review.”

## Obtain process acceptance before PCBA payment

“Can Economic assemble all 25 top positions exactly as supplied, on five singles, with lead-free no-clean paste and no wash? Confirm acceptance of BZ1 at 0.925 mm from the side and the flush USB mouth under §2.3. Keep tabs away from J1, BZ1 and the tie slots. For C5181320, identify the OPSCO reel variant and supply its applicable production curve and moisture controls (MSL 5a, 24 h). Confirm peak, dwell and pass count on your fixed 255 ±5 °C line for that LED, Murata C113159, GCT C3020560 and switch C778128. Confirm the switch lot's exposure limits. Confirm adequate paste, wetting and inspection for all four recessed USB stakes on 1.6 mm stock. Do not wash or air-blast the sounder. Stop for approval if any requirement needs a substitution, omitted joint, different process or added charge.”

## Routine production review and first article

Review the top-side machine overlay, not only the importer's red dots. J1 is at (−1.475, −73.7225), 0°, mouth toward −Y. The corrected pickup coordinate is not the mouth or a certified nozzle datum. Check both pegs, four stakes and all 12 tails. BZ1 is at (−0.500, −19.000), 90°, outlet toward −X. D1–D3 have pin 1 at +X/−Y. U1 pin 1 faces +X/+Y, U2 pin 1 −X/−Y, and Q1 gate −X/+Y. S1 spans X. Check all 25 placements against the pads. Confirm four S1 paste deposits and two BZ1 deposits. Review the removable tooling map. These are routine approval steps unless the factory proposes a product change.

On receipt, check finished dimensions and dry fit. Inspect all four shell joints for wetting and retention. Inspect USB tails for bridges. Check switch operation, USB enumeration in both orientations, all RGBW channels, and sound through the unobstructed outlet. JLC's visual and automated optical inspection does not include a universal power-on test or proof of hidden joint fill. First-article tests do not replace process acceptance before payment.
