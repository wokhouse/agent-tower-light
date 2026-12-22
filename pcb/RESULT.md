The front film reads `github.com/wokhouse/agent-tower-light  Jade Fung 2026` on one baseline, with USB at left. The two space cells between the URL and the credit clear the via at native Y = 28.8 mm. No component label changed.

The old 1.000 mm slot offset puts 4.951 mm² of the new ink inside the protected sounder area. The body and outlet together span the upper half at that station. The first ink now sits 30.550 mm from the slot edge, 29.550 mm farther right. This is the first position after the outlet with the selected 0.500 mm margin. The baseline moved 0.0582 mm toward the long edge, to native X = −7.750 mm.

All strokes have round ends and a 0.180 mm diameter. The centerline grid uses 95% of the standard component-label scale and preserves its angles. The cap centerline height is 1.140 mm instead of 1.200 mm. Total line ink height is 1.700 mm instead of the parent’s 1.769 mm. Fixed advance is 1.100 mm versus 1.250 mm for standard labels and 1.092 mm for the parent line. The minimum letter gap is 0.160 mm. The smallest closed letter opening admits a 0.200 mm circle. Each hyphen measures 0.940 × 0.180 mm on film.

Minimum distances from final lettering ink, in mm:

    Sound outlet                  0.500  (overlap: 5.292 mm² → zero)
    Nearest part body (BZ1)       1.006
    Front pad mask opening        2.735
    Front probe                  51.822
    Board edge                    0.495
    Strap bow                     3.260
    Via outer rim                 0.380
    Drill wall                    0.530

The complete URL band and each credit word band also clear every hole. Their minimum clearance to a via rim is 0.205 mm. measurements.json contains both ink and band results.

The native build and the final package match in film geometry. All 186 inherited front service primitives remain intact. Only F_SilkScreen.gbr changed among the 11 archive members. The rear legend, BOM and CPL match the immediate parent byte for byte. preview.png shows the full board from the final films.

Run `sha256sum -c SHA256SUMS` to check this handoff. To rebuild separately, copy this directory beside the same source folders and run `sh build.sh` in the copy. Only factory/ contains order inputs. No upload or order took place.
