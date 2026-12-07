# GenOffice DOCX

[Chinese](README.md) · English

`@clowder-ai/genoffice-docx` is the Host-governed DOCX renderer provider for
Clowder AI: it contributes a `content-editor-provider` surface so a compatible
Host can open Word documents (`application/vnd.openxmlformats-officedocument.wordprocessingml.document`)
for collaborative editing — load, settle, comment, and tracked-change
operations — inside a dedicated-origin sandboxed iframe with a semantic
materializer worker. A compatible Host opens DOCX, PDF, PPTX and XLSX as read-only previews from the Workspace file tree. Choose **Collaborative editing** to start a DOCX editing session. PDF and PPTX support paging and zoom. PDFs with a text layer also support selection and search. Complex fonts, SmartArt, 3D and some embedded objects may render differently from PowerPoint. The file menu can open the original in the system default application.

Click an XLSX file in the project tree to open its read-only text preview. The preview keeps worksheet order and original row numbers. Hidden and very hidden worksheets, hidden rows and hidden columns are omitted from the preview and its limits. Filtered results follow the row visibility saved in the file. The preview does not recalculate filter criteria.

The preview shows up to 20,000 cells per worksheet and up to 32 worksheets and 80,000 cells per workbook, with any truncation shown before the affected content. It omits styles, merged ranges, row heights, column widths and number formats. Dates appear as stored serial values. Use the title bar to open the original workbook in your default application.

Preview images are limited to 50 million pixels. PDF zoom reduces rendering resolution as needed to stay within the canvas budget. Some EMF, WMF, and TIFF images in PPTX may render as placeholders.

## What the plugin declares

- The `edit-docx` feature, contributing the `genoffice-docx` content editor
  provider (`renderer/index.html`, integrity-bound entrypoint,
  `sandbox: dedicated-origin-iframe`, `navigationPolicy: navigation-api-deny`,
  bridge version 1.0.0).
- The `preview-office` feature declares DOCX, PDF, PPTX and XLSX on a separate read-only iframe entrypoint.
- `manifest.json` is a generated package export and must remain mechanically
  identical to `plugin.yaml`.

## Authority boundary

The Host owns installation, caller context, configuration and secrets, document
access policy, and lifecycle supervision. The package declares a renderer
surface and ships only renderer/worker assets; it never mints handles, never
reads ambient Host state, and never reaches outside its dedicated origin.

The Host owns installation, caller context, credentials and lifecycle; saving configuration preserves enable intent. The language link opens a separate document and does not imply automatic language selection.
