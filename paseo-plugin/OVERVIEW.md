Drives the USB Agent Tower Light from live Paseo workspace states.

Red turns on when any workspace needs input or fails. Green turns on when a workspace finishes and needs review, and clears as soon as the workspace moves to done. Blue turns on when a workspace is running or waiting.

When sound is enabled, the piezo plays a distinct chirp when a workspace becomes blocked or finishes. On X1 firmware, a local turn that completes after at least 30 minutes of work uses the selected milestone tune instead if Paseo can verify it was the only agent in its workspace. Permission wait time does not count. Short runs, ambiguous workspace completions, remote turns, and older firmware keep the normal chirp. Muting or a blocked alert requests an audio stop independently of the LED update.

Choose a milestone tune under Settings > Agent Tower Light. Die Forelle is the default. Changing the tune saves it for this host and plays up to five seconds on the tower when sound is on. Hardware Test > All On lights all three bands at the current brightness for five seconds before live mirroring resumes.

Requires the CH552G Agent Tower Light USB board connected to the Paseo host (macOS or Linux) and Paseo 0.21.5 or later. On Linux the plugin needs serial device access, `/usr/bin/fuser`, and `/usr/bin/python3`. The plugin and the terminal player cannot own the tower at the same time. Settings live under Settings > Agent Tower Light and control sound, chirp triggers, brightness, and hardware tests.
