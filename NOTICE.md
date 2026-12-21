# Third-party notice

The file `plugin/lake.js` (and the copy of it inlined into `plugin/client.js`)
is the "FrozenLake" 2D rendering engine used by Google AI Studio's composer
overlay. It was extracted from publicly served frontend assets for
interoperability and personal/local use.

- Copyright in that engine belongs to Google and/or its licensors.
- It is **not** covered by the MIT license that applies to the rest of this
  repository.
- If you intend to redistribute this repository or a product built on it,
  review the applicable terms yourself and replace the engine if necessary.

The SVG displacement-map refraction layer in `plugin/client.js` follows the
same approach as the AI Studio overlay; the plugin glue code, configuration
schema, DSH integration, tests and documentation in this repository are
original work released under the MIT license (see `LICENSE`).
