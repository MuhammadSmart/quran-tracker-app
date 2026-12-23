# Model licence

The model weights in `Sources/TasmeeEngine/Model/tasmee/model.tsm` (the same weights as ONNX:
`model/model.int8.onnx`, and in fp32 on the
[`model-wasl-e31` release](https://github.com/Golden-Quran/tasmee-engine/releases/tag/model-wasl-e31))
are licensed under
**Creative Commons Attribution-ShareAlike 4.0 International (CC BY-SA 4.0)**:
https://creativecommons.org/licenses/by-sa/4.0/legalcode

You may use the model in any app, free or paid, and change or retrain it, provided you:

- **credit** it: "Tasmee model by Golden Quran (https://github.com/Golden-Quran/tasmee-engine),
  CC BY-SA 4.0", and keep the training-data credits in [NOTICE](NOTICE);
- release a **changed or retrained model** (weights derived from these) under CC BY-SA 4.0 too.

As we read CC BY-SA 4.0, shipping the unchanged model inside an app is a collection, not an
adaptation: the app's own code keeps its own licence.

The code of this repository is licensed separately: it is public domain under the Unlicense ([LICENSE](LICENSE)).
`tokens.txt` and `word_spans.json` are data derived from the Tanzil Quran text (CC BY 3.0, see NOTICE).
