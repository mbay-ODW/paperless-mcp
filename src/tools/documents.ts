import { McpServer } from "@modelcontextprotocol/server";
import { DEFAULT_MAX_CHARS, MAX_MAX_CHARS, findSnippets, windowText } from "./utils/textSlice";
import { z } from "zod";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { convertDocsWithNames } from "../api/documentEnhancer";
import { PaperlessAPI } from "../api/PaperlessAPI";
import { BulkEditParameters, Document } from "../api/types";
import { arrayNotEmpty, objectNotEmpty } from "./utils/empty";
import { withErrorHandling } from "./utils/middlewares";
import { validateCustomFields } from "./utils/monetary";
import { CUSTOM_FIELD_VALUE_DESCRIPTION } from "./utils/descriptions";
import {
  RELAY_LINK_HINWEIS,
  dateinameAusContentDisposition,
  relayAblegen,
  urlAbholen,
} from "../api/relay";

// Container-side directory the export tool writes ZIPs into. The host
// path is configured via the docker-compose volume mount; the value
// here is just the in-container mount point. Defaults to /data/exports
// (matches the convention used in docker-compose.yml).
const EXPORT_DIR = process.env.PAPERLESS_EXPORT_DIR ?? "/data/exports";

export function registerDocumentTools(server: McpServer, api: PaperlessAPI) {
  server.registerTool(
    "bulk_edit_documents",
    {
      description:
        "Perform bulk operations on multiple documents. Note: 'remove_tag' removes a tag from specific documents (tag remains in system), while 'delete_tag' permanently deletes a tag from the entire system. ⚠️ WARNING: 'delete' method permanently deletes documents and requires confirmation.",
      inputSchema: z.object({
        documents: z.array(z.number()),
        method: z.enum([
          "set_correspondent",
          "set_document_type",
          "set_storage_path",
          "add_tag",
          "remove_tag",
          "modify_tags",
          "modify_custom_fields",
          "delete",
          "reprocess",
          "set_permissions",
          "merge",
          "split",
          "rotate",
          "delete_pages",
        ]),
        correspondent: z.number().optional(),
        document_type: z.number().optional(),
        storage_path: z.number().optional(),
        tag: z.number().optional(),
        add_tags: z.array(z.number()).optional().transform(arrayNotEmpty),
        remove_tags: z.array(z.number()).optional().transform(arrayNotEmpty),
        add_custom_fields: z
          .array(
            z.object({
              field: z.number(),
              value: z
                .union([z.string(), z.number(), z.boolean(), z.array(z.number()), z.null()])
                .describe(CUSTOM_FIELD_VALUE_DESCRIPTION),
            })
          )
          .optional()
          .transform(arrayNotEmpty),
        remove_custom_fields: z.array(z.number()).optional().transform(arrayNotEmpty),
        permissions: z
          .object({
            owner: z.number().nullable().optional(),
            set_permissions: z
              .object({
                view: z.object({
                  users: z.array(z.number()),
                  groups: z.array(z.number()),
                }),
                change: z.object({
                  users: z.array(z.number()),
                  groups: z.array(z.number()),
                }),
              })
              .optional(),
            merge: z.boolean().optional(),
          })
          .optional()
          .transform(objectNotEmpty),
        metadata_document_id: z.number().optional(),
        delete_originals: z.boolean().optional(),
        pages: z.string().optional(),
        degrees: z.number().optional(),
        confirm: z
          .boolean()
          .optional()
          .describe("Must be true when method is 'delete' to confirm destructive operation"),
      }),
    },
    withErrorHandling(async (args, extra) => {
      if (!api) throw new Error("Please configure API connection first");
      if (args.method === "delete" && !args.confirm) {
        throw new Error(
          "Confirmation required for destructive operation. Set confirm: true to proceed."
        );
      }
      const { documents, method, add_custom_fields, confirm, ...parameters } = args;

      validateCustomFields(add_custom_fields);

      // Transform add_custom_fields into the two separate API parameters
      const apiParameters: BulkEditParameters = { ...parameters };
      if (add_custom_fields && add_custom_fields.length > 0) {
        apiParameters.assign_custom_fields = add_custom_fields.map((cf) => cf.field);
        apiParameters.assign_custom_fields_values = add_custom_fields;
      }

      const response = await api.bulkEditDocuments(documents, method, apiParameters);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ result: response.result || response }),
          },
        ],
      };
    })
  );

  server.registerTool(
    "post_document",
    {
      description:
        "Upload a new document to Paperless-NGX with optional metadata like title, correspondent, document type, tags, and custom fields. " +
        "PREFERRED: pass `url` (e.g. a download link from the file relay or another MCP tool such as a Nextcloud/mail/print link) – " +
        "the server fetches the file itself, nothing travels through the chat. Only use `file` (base64) for small files that exist " +
        "nowhere else. Exactly one of `url` or `file` is required; `filename` is optional with `url` (taken from the download).",
      inputSchema: z.object({
        url: z
          .string()
          .optional()
          .describe(
            "HTTPS URL of the file to upload (preferred over `file`). Links of the file relay are fetched internally."
          ),
        file: z
          .string()
          .optional()
          .describe("Base64-encoded file content – only if no `url` is available"),
        filename: z
          .string()
          .optional()
          .describe("Name of the file; required with `file`, optional with `url`"),
        title: z.string().optional(),
        created: z.string().optional(),
        correspondent: z.number().optional(),
        document_type: z.number().optional(),
        storage_path: z.number().optional(),
        tags: z.array(z.number()).optional(),
        archive_serial_number: z.number().optional(),
        custom_fields: z.array(z.number()).optional(),
      }),
    },
    withErrorHandling(async (args, extra) => {
      if (!api) throw new Error("Please configure API connection first");
      const { file, url, filename, ...metadata } = args;
      if ((file ? 1 : 0) + (url ? 1 : 0) !== 1) {
        throw new Error("Provide exactly one of `url` (preferred) or `file` (base64).");
      }

      let document: Buffer;
      let name: string;
      if (url) {
        const abgeholt = await urlAbholen(url);
        document = abgeholt.data;
        name = filename || abgeholt.filename;
      } else {
        if (!filename) throw new Error("`filename` is required when uploading via `file`.");
        // Validate base64 input
        const base64Regex = /^[A-Za-z0-9+/]*={0,2}$/;
        if (!base64Regex.test(file!)) {
          throw new Error("Invalid base64-encoded file data. Please provide a valid base64 string.");
        }
        document = Buffer.from(file!, "base64");
        name = filename;
      }

      const response = await api.postDocument(document, name, metadata);
      let result;
      if (typeof response === "string" && /^\d+$/.test(response)) {
        result = { id: Number(response) };
      } else {
        result = { status: response };
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(result),
          },
        ],
      };
    })
  );

  server.registerTool(
    "list_documents",
    {
      description:
        "List and filter documents by fields such as title, correspondent, document type, tag, storage path, creation date, and more. IMPORTANT: For queries like 'the last 3 contributions' or when searching by tag, correspondent, document type, or storage path, you should FIRST use the relevant tool (e.g., 'list_tags', 'list_correspondents', 'list_document_types', 'list_storage_paths') to find the correct ID, and then use that ID as a filter here. Only use the 'search' argument for free-text search when no specific field applies. Using the correct ID filter will yield much more accurate results. Note: Document content is excluded from results by default. Use 'get_document_content' to retrieve content when needed.",
      inputSchema: z.object({
        page: z.number().optional(),
        page_size: z.number().optional(),
        search: z.string().optional(),
        correspondent: z.number().optional(),
        document_type: z.number().optional(),
        tag: z.number().optional(),
        storage_path: z.number().optional(),
        created__date__gte: z.string().optional(),
        created__date__lte: z.string().optional(),
        ordering: z.string().optional(),
      }),
    },
    withErrorHandling(async (args, extra) => {
      if (!api) throw new Error("Please configure API connection first");
      const query = new URLSearchParams();
      if (args.page) query.set("page", args.page.toString());
      if (args.page_size) query.set("page_size", args.page_size.toString());
      if (args.search) query.set("search", args.search);
      if (args.correspondent) query.set("correspondent__id", args.correspondent.toString());
      if (args.document_type) query.set("document_type__id", args.document_type.toString());
      if (args.tag) query.set("tags__id", args.tag.toString());
      if (args.storage_path) query.set("storage_path__id", args.storage_path.toString());
      if (args.created__date__gte) query.set("created__date__gte", args.created__date__gte);
      if (args.created__date__lte) query.set("created__date__lte", args.created__date__lte);
      if (args.ordering) query.set("ordering", args.ordering);

      const docsResponse = await api.getDocuments(query.toString() ? `?${query.toString()}` : "");
      return convertDocsWithNames(docsResponse, api);
    })
  );

  server.registerTool(
    "get_document",
    {
      description:
        "Get a specific document by ID with full details including correspondent, document type, tags, and custom fields. Note: Document content is excluded from results by default. Use 'get_document_content' to retrieve content when needed.",
      inputSchema: z.object({
        id: z.number(),
      }),
    },
    withErrorHandling(async (args, extra) => {
      if (!api) throw new Error("Please configure API connection first");
      const doc = await api.getDocument(args.id);
      return convertDocsWithNames(doc, api);
    })
  );

  server.registerTool(
    "get_document_content",
    {
      description:
        "Get the text content (OCR text) of a document by ID without flooding the context: returns a window " +
        `of the text (offset/max_chars, default ${DEFAULT_MAX_CHARS} characters; when truncated=true call again ` +
        "with offset=next_offset), or with query only the passages matching the search words (±300 characters, " +
        "with offset and an approximate page). text_length and page_count tell how big the document is. For long " +
        "documents search with query first, then read around the hit offsets.",
      inputSchema: z.object({
        id: z.number(),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Character offset to start from (default 0)"),
        max_chars: z
          .number()
          .int()
          .min(100)
          .max(MAX_MAX_CHARS)
          .optional()
          .describe(`Maximum characters returned (default ${DEFAULT_MAX_CHARS})`),
        query: z
          .string()
          .optional()
          .describe(
            "Search words (case-insensitive, any word matches). Returns up to 20 passages instead of the text."
          ),
      }),
    },
    withErrorHandling(async (args, extra) => {
      if (!api) throw new Error("Please configure API connection first");
      const doc = await api.getDocument(args.id);
      const text = doc.content ?? "";
      const pageCount = (doc as any).page_count ?? null;
      const base = { id: doc.id, title: doc.title, page_count: pageCount };
      if (args.query) {
        const result = findSnippets(text, args.query, pageCount);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ...base,
                text_length: text.length,
                query: args.query,
                ...result,
                ...(result.total_hits > result.hits.length
                  ? { note: "More hits than shown – narrow the query." }
                  : {}),
              }),
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ...base,
              ...windowText(text, args.offset ?? 0, args.max_chars ?? DEFAULT_MAX_CHARS),
            }),
          },
        ],
      };
    })
  );

  server.registerTool(
    "search_documents",
    {
      description:
        "Full text search for documents. This tool is for searching document content, title, and metadata using a full text query. For general document listing or filtering by fields, use 'list_documents' instead. Note: Document content is excluded from results by default. Use 'get_document_content' to retrieve content when needed.",
      inputSchema: z.object({
        query: z.string(),
      }),
    },
    withErrorHandling(async (args, extra) => {
      if (!api) throw new Error("Please configure API connection first");
      const docsResponse = await api.searchDocuments(args.query);
      return convertDocsWithNames(docsResponse, api);
    })
  );

  const MAX_DOWNLOADS_SCHEMA = z
    .number()
    .int()
    .min(1)
    .max(3)
    .optional()
    .describe("How often the link may be downloaded (1–3, relay default if omitted)");

  server.registerTool(
    "download_document",
    {
      description:
        "Download a document file by ID. By default returns a short-lived download link (download_url) via the file relay – " +
        "the file does NOT travel through the chat. Give the link to the user or pass it as `url` to another tool. " +
        "Set as_base64=true only if you really need the bytes inline (old behaviour, small files only).",
      inputSchema: z.object({
        id: z.number(),
        original: z.boolean().optional(),
        as_base64: z
          .boolean()
          .optional()
          .describe("Return the file as base64 resource instead of a link (default false)"),
        max_downloads: MAX_DOWNLOADS_SCHEMA,
      }),
    },
    withErrorHandling(async (args, extra) => {
      if (!api) throw new Error("Please configure API connection first");
      if (!args.as_base64) {
        return dokumentAlsLink(api, args.id, args.original, args.max_downloads);
      }
      const { data, filename, mimeType } = await dokumentLaden(api, args.id, args.original);

      // RFC 3986: an MCP resource `uri` must have a scheme. `document-1583.pdf`
      // alone is rejected by the SDK validator with "malformed response".
      // We synthesise a `paperless://documents/<id>/<filename>` URI so the
      // resource is uniquely identifiable and the validator is happy.
      const safeName = encodeURIComponent(filename);
      const uri = `paperless://documents/${args.id}/${safeName}`;

      return {
        content: [
          {
            type: "resource",
            resource: {
              uri,
              blob: data.toString("base64"),
              mimeType,
            },
          },
        ],
      };
    })
  );

  server.registerTool(
    "paperless_file_link",
    {
      description:
        "Create a short-lived download link (file relay) for a Paperless document – the file does NOT travel through the chat. " +
        "Use this to hand a document to the user or to another tool (printing, Nextcloud, mail, …) that accepts a `url`. " +
        "Returns download_url, filename, mime_type, size_bytes, expires_in_seconds.",
      inputSchema: z.object({
        id: z.number().describe("Document ID"),
        original: z
          .boolean()
          .optional()
          .describe("If true, link the original file instead of the archived (OCR) PDF"),
        max_downloads: MAX_DOWNLOADS_SCHEMA,
      }),
    },
    withErrorHandling(async (args, extra) => {
      if (!api) throw new Error("Please configure API connection first");
      return dokumentAlsLink(api, args.id, args.original, args.max_downloads);
    })
  );

  server.registerTool(
    "export_documents_to_volume",
    {
      description: [
        "Download multiple documents as a ZIP and write it directly to a",
        "host-mounted volume on the server – the file does NOT travel",
        "through Claude's context window. Use this for any export larger",
        "than a handful of documents.",
        "",
        "The container writes the ZIP into the directory specified by the",
        "PAPERLESS_EXPORT_DIR env var (default: /data/exports). Mount that",
        "directory to a host path in your docker-compose.yml, e.g.:",
        "  volumes:",
        "    - /volume1/docker/Paperless-MCP/exports:/data/exports",
        "",
        "The tool returns only the resulting filename + container/host",
        "path + size, never the bytes. Pick the file up via SMB / SFTP /",
        "Synology File Station / similar from the host path.",
      ].join(" "),
      inputSchema: z.object({
        ids: z.array(z.number()).min(1).describe("List of document IDs to include in the archive"),
        filename: z
          .string()
          .optional()
          .describe(
            "Optional filename for the ZIP (default: paperless-export-<timestamp>.zip). Subdirectories not allowed; basename only."
          ),
        content: z
          .enum(["archive", "originals", "both"])
          .optional()
          .describe("Which file copy to include (default: 'archive' – the OCR'd PDF view)"),
        compression: z
          .enum(["none", "deflated", "bzip2", "lzma"])
          .optional()
          .describe("ZIP entry compression. 'none' is fastest; PDFs don't shrink further."),
        follow_formatting: z
          .boolean()
          .optional()
          .describe(
            "If true, mirror the on-disk directory layout configured in Paperless's filename-formatting setting"
          ),
      }),
    },
    withErrorHandling(async (args, extra) => {
      if (!api) throw new Error("Please configure API connection first");

      // Resolve target filename. Strip any directory components – the
      // user shouldn't be able to escape the export dir via "../etc".
      const baseName = path
        .basename(
          args.filename ??
            `paperless-export-${new Date()
              .toISOString()
              .replace(/[:.]/g, "-")
              .replace(/T/, "_")
              .replace(/Z$/, "")}.zip`
        )
        .replace(/[/\\]/g, "_");
      const fullPath = path.join(EXPORT_DIR, baseName);

      // Make sure the export dir exists – if the user forgot to mount it
      // we want a clear error instead of a cryptic ENOENT.
      try {
        await fs.mkdir(EXPORT_DIR, { recursive: true });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Cannot create export directory ${EXPORT_DIR}: ${msg}. ` +
            `Make sure it is mounted as a volume in docker-compose.yml ` +
            `(e.g. - /volume1/.../exports:/data/exports) and writable by ` +
            `the container user.`
        );
      }

      const response = await api.bulkDownload(
        args.ids,
        args.content ?? "archive",
        args.compression ?? "none",
        args.follow_formatting ?? false
      );

      const bytes = new Uint8Array(response.data);
      await fs.writeFile(fullPath, bytes);

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ok: true,
                document_count: args.ids.length,
                container_path: fullPath,
                filename: baseName,
                size_bytes: bytes.byteLength,
                size_human: formatBytes(bytes.byteLength),
                hint: `File written inside the container at ${fullPath}. Pick it up from the host directory you mounted to ${EXPORT_DIR} (typically a Synology/NAS share).`,
              },
              null,
              2
            ),
          },
        ],
      };
    })
  );

  server.registerTool(
    "bulk_download_documents",
    {
      description: [
        "Download multiple documents in one call as a single ZIP archive.",
        "Wraps the Paperless /api/documents/bulk_download/ endpoint and",
        "returns the ZIP as a base64 resource (mimeType application/zip).",
        "",
        "Heads-up: the response is base64-encoded and travels through the",
        "MCP context window – stay below ~10-20 MB of total document size",
        "to avoid blowing the LLM's context. For larger batches, narrow the",
        "ID list, set content='archive' (smaller than 'both'), or call",
        "download_document per id and stream out-of-band.",
        "Set as_link=true to get a short-lived download link (file relay)",
        "instead of base64 – preferred, nothing travels through the chat.",
      ].join(" "),
      inputSchema: z.object({
        ids: z.array(z.number()).min(1).describe("List of document IDs to include in the archive"),
        content: z
          .enum(["archive", "originals", "both"])
          .optional()
          .describe("Which file copy to include (default: 'archive' – the OCR'd PDF view)"),
        compression: z
          .enum(["none", "deflated", "bzip2", "lzma"])
          .optional()
          .describe("ZIP entry compression. 'none' is fastest; PDFs don't shrink further."),
        follow_formatting: z
          .boolean()
          .optional()
          .describe(
            "If true, mirror the on-disk directory layout configured in Paperless's filename-formatting setting"
          ),
        as_link: z
          .boolean()
          .optional()
          .describe("Return a short-lived download link via the file relay instead of base64 (default false)"),
        max_downloads: MAX_DOWNLOADS_SCHEMA,
      }),
    },
    withErrorHandling(async (args, extra) => {
      if (!api) throw new Error("Please configure API connection first");
      const response = await api.bulkDownload(
        args.ids,
        args.content ?? "archive",
        args.compression ?? "none",
        args.follow_formatting ?? false
      );

      // Filename hint from Content-Disposition (Paperless sets one) → fallback.
      const cdRaw =
        typeof response.headers.get === "function"
          ? response.headers.get("content-disposition")
          : response.headers["content-disposition"];
      const filename = cdRaw?.split("filename=")[1]?.replace(/"/g, "") || "documents.zip";

      const ctRaw =
        typeof response.headers.get === "function"
          ? response.headers.get("content-type")
          : response.headers["content-type"];
      const mimeType = (ctRaw ?? "application/zip").split(";")[0].trim();

      if (args.as_link) {
        const ablage = await relayAblegen(new Uint8Array(response.data), filename, mimeType, {
          maxDownloads: args.max_downloads,
        });
        return linkAntwort(ablage, { document_count: args.ids.length });
      }

      const safeName = encodeURIComponent(filename);
      const uri = `paperless://documents/bulk/${safeName}`;

      const blob = Buffer.from(new Uint8Array(response.data)).toString("base64");

      return {
        content: [
          {
            type: "resource",
            resource: {
              uri,
              blob,
              mimeType,
            },
          },
        ],
      };
    })
  );

  server.registerTool(
    "get_document_thumbnail",
    {
      description:
        "Get a document thumbnail (image preview) by ID. Returns the thumbnail as a base64-encoded WebP image resource.",
      inputSchema: z.object({
        id: z.number(),
      }),
    },
    withErrorHandling(async (args, extra) => {
      if (!api) throw new Error("Please configure API connection first");
      const response = await api.getThumbnail(args.id);

      const ctRaw =
        typeof response.headers.get === "function"
          ? response.headers.get("content-type")
          : response.headers["content-type"];
      const mimeType = (ctRaw ?? "image/webp").split(";")[0].trim();

      // Use a real URI (scheme + path) so the MCP SDK validator accepts the
      // resource – passing `document-<id>-thumb.webp` alone produced
      // "malformed response" on the client side.
      const uri = `paperless://documents/${args.id}/thumbnail`;

      const blob = Buffer.from(new Uint8Array(response.data)).toString("base64");

      return {
        content: [
          {
            type: "resource",
            resource: {
              uri,
              blob,
              mimeType,
            },
          },
        ],
      };
    })
  );

  server.registerTool(
    "update_document",
    {
      description:
        "Update a specific document with new values. This tool allows you to modify any document field including title, correspondent, document type, storage path, tags, custom fields, and more. Only the fields you specify will be updated.",
      inputSchema: z.object({
        id: z.number().describe("The ID of the document to update"),
        title: z
          .string()
          .max(128)
          .optional()
          .describe("The new title for the document (max 128 characters)"),
        correspondent: z
          .number()
          .nullable()
          .optional()
          .describe("The ID of the correspondent to assign"),
        document_type: z
          .number()
          .nullable()
          .optional()
          .describe("The ID of the document type to assign"),
        storage_path: z
          .number()
          .nullable()
          .optional()
          .describe("The ID of the storage path to assign"),
        tags: z.array(z.number()).optional().describe("Array of tag IDs to assign to the document"),
        content: z
          .string()
          .optional()
          .describe("The raw text content of the document (used for searching)"),
        created: z.string().optional().describe("The creation date in YYYY-MM-DD format"),
        archive_serial_number: z
          .number()
          .optional()
          .describe("The archive serial number (0-4294967295)"),
        owner: z
          .number()
          .nullable()
          .optional()
          .describe("The ID of the user who owns the document"),
        custom_fields: z
          .array(
            z.object({
              field: z.number().describe("The custom field ID"),
              value: z
                .union([z.string(), z.number(), z.boolean(), z.array(z.number()), z.null()])
                .describe(CUSTOM_FIELD_VALUE_DESCRIPTION),
            })
          )
          .optional()
          .describe("Array of custom field values to assign"),
      }),
    },
    withErrorHandling(async (args, extra) => {
      if (!api) throw new Error("Please configure API connection first");
      const { id, ...updateData } = args;

      validateCustomFields(updateData.custom_fields);

      const response = await api.updateDocument(id, updateData as Partial<Document>);

      return convertDocsWithNames(response, api);
    })
  );
}

/** Read a response header from axios (Map-like object or plain dict). */
function headerWert(response: { headers: any }, name: string): string | undefined {
  const h = response.headers ?? {};
  const wert = typeof h.get === "function" ? h.get(name) : h[name];
  return wert == null ? undefined : String(wert);
}

/** Load a document file from Paperless with filename and MIME type. */
async function dokumentLaden(api: PaperlessAPI, id: number, original?: boolean) {
  const response = await api.downloadDocument(id, original);
  const filename =
    dateinameAusContentDisposition(headerWert(response, "content-disposition")) ||
    `document-${id}.pdf`;
  // The Paperless API echoes the actual MIME type back; default to
  // application/pdf since that's what `?original=false` returns.
  const mimeType = (headerWert(response, "content-type") ?? "application/pdf").split(";")[0].trim();
  // axios `responseType: "arraybuffer"` gives an ArrayBuffer or a Buffer.
  const data = Buffer.from(new Uint8Array(response.data));
  return { data, filename, mimeType };
}

/** Put a document into the file relay and return the link as tool result. */
async function dokumentAlsLink(
  api: PaperlessAPI,
  id: number,
  original?: boolean,
  maxDownloads?: number
) {
  const { data, filename, mimeType } = await dokumentLaden(api, id, original);
  const ablage = await relayAblegen(data, filename, mimeType, { maxDownloads });
  return linkAntwort(ablage, { id });
}

function linkAntwort(
  ablage: Awaited<ReturnType<typeof relayAblegen>>,
  extra: Record<string, unknown>
) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          ...extra,
          download_url: ablage.download_url,
          filename: ablage.filename,
          mime_type: ablage.mime_type,
          size_bytes: ablage.size_bytes,
          expires_in_seconds: ablage.expires_in_seconds,
          max_downloads: ablage.max_downloads,
          hinweis: RELAY_LINK_HINWEIS,
        }),
      },
    ],
  };
}

/** Pretty-print a byte count (B / KB / MB / GB). Used by the export tool. */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx++;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unitIdx]}`;
}
