<!-- [![MseeP.ai Security Assessment Badge](https://mseep.net/pr/nloui-paperless-mcp-badge.png)](https://mseep.ai/app/nloui-paperless-mcp) -->

# Paperless-NGX MCP Server

![CodeRabbit Pull Request Reviews](https://img.shields.io/coderabbit/prs/github/baruchiro/paperless-mcp?utm_source=oss&utm_medium=github&utm_campaign=baruchiro%2Fpaperless-mcp&labelColor=171717&color=FF570A&link=https%3A%2F%2Fcoderabbit.ai&label=CodeRabbit+Reviews)

An MCP (Model Context Protocol) server for interacting with a Paperless-NGX API server. This server provides tools for managing documents, tags, correspondents, and document types in your Paperless-NGX instance.

## Quick Start

[![Install MCP Server](https://cursor.com/deeplink/mcp-install-light.svg)](https://cursor.com/install-mcp?name=paperless&config=eyJjb21tYW5kIjoibnB4IC15IEBiYXJ1Y2hpcm8vcGFwZXJsZXNzLW1jcEBsYXRlc3QiLCJlbnYiOnsiUEFQRVJMRVNTX1VSTCI6Imh0dHA6Ly95b3VyLXBhcGVybGVzcy1pbnN0YW5jZTo4MDAwIiwiUEFQRVJMRVNTX0FQSV9LRVkiOiJ5b3VyLWFwaS10b2tlbiJ9fQ%3D%3D)

### Installation

Add these to your MCP config file:

// STDIO mode (recommended for local or CLI use)
```json
"paperless": {
  "command": "npx",
  "args": [
    "-y",
    "@baruchiro/paperless-mcp@latest",
  ],
  "env": {
    "PAPERLESS_URL": "http://your-paperless-instance:8000",
    "PAPERLESS_API_KEY": "your-api-token",
    "PAPERLESS_PUBLIC_URL": "https://your-public-domain.com"
  }
}
```

// HTTP mode (recommended for Docker or remote use)
```json
"paperless": {
  "command": "docker",
  "args": [
    "run",
    "-i",
    "--rm",
    "ghcr.io/baruchiro/paperless-mcp:latest",
  ],
  "env": {
    "PAPERLESS_URL": "http://your-paperless-instance:8000",
    "PAPERLESS_API_KEY": "your-api-token",
    "PAPERLESS_PUBLIC_URL": "https://your-public-domain.com"
  }
}
```

3. Get your API token:
   1. Log into your Paperless-NGX instance
   2. Click your username in the top right
   3. Select "My Profile"
   4. Click the circular arrow button to generate a new token

4. Replace the placeholders in your MCP config:
   - `http://your-paperless-instance:8000` with your Paperless-NGX URL
   - `your-api-token` with the token you just generated
   - `https://your-public-domain.com` with your public Paperless-NGX URL (optional, falls back to PAPERLESS_URL)

That's it! Now you can ask Claude to help you manage your Paperless-NGX documents.

### Example Usage

Here are some things you can ask Claude to do:

- "Show me all documents tagged as 'Invoice'"
- "Search for documents containing 'tax return'"
- "Create a new tag called 'Receipts' with color #FF0000"
- "Download document #123"
- "List all correspondents"
- "Create a new document type called 'Bank Statement'"

## Available Tools

### Document Operations

#### list_documents
Get a paginated list of all documents.

Parameters:
- page (optional): Page number
- page_size (optional): Number of documents per page

```typescript
list_documents({
  page: 1,
  page_size: 25
})
```

#### get_document
Get a specific document by ID.

Parameters:
- id: Document ID

```typescript
get_document({
  id: 123
})
```

#### get_document_content
Returns a document's OCR text in pieces, so long documents don't fill the context.

Parameters:
- id: Document ID
- offset (optional): character offset to start from (default 0)
- max_chars (optional): characters to return (default 15000, max 200000)
- query (optional): search words. Returns up to 20 passages (±300 characters) with offset and an
  approximate page, instead of the text itself.

The response has `text_length`, `page_count`, `truncated` and `next_offset`. When
`truncated` is true, call again with `offset=next_offset`. Paperless stores OCR text without
page breaks, so `approx_page` is only an estimate based on the position in the text.

```typescript
get_document_content({ id: 23, query: "Erstattungsbetrag" })
```

#### search_documents
Full-text search across documents.

Parameters:
- query: Search query string

```typescript
search_documents({
  query: "invoice 2024"
})
```

#### download_document
Download a document file by ID. By default the file is placed on the file relay and the tool returns a short-lived link (`download_url`, `filename`, `mime_type`, `size_bytes`, `expires_in_seconds`) – the bytes do not travel through the chat. See [File relay](#file-relay).

Parameters:
- id: Document ID
- original (optional): If true, downloads original file instead of archived version
- as_base64 (optional, default false): Return the file as base64 resource (old behaviour)
- max_downloads (optional, 1–3): How often the link may be downloaded

```typescript
download_document({
  id: 123,
  original: false
})
```

#### paperless_file_link
Same as `download_document` in link mode, as a clearly named tool: returns a short-lived download link for a document.

Parameters:
- id: Document ID
- original (optional): Link the original file instead of the archived version
- max_downloads (optional, 1–3)

```typescript
paperless_file_link({ id: 123, max_downloads: 1 })
```

#### get_document_thumbnail
Get a document thumbnail (image preview) by ID. Returns the thumbnail as a base64-encoded WebP image resource.

Parameters:
- id: Document ID

```typescript
get_document_thumbnail({
  id: 123
})
```

#### bulk_edit_documents
Perform bulk operations on multiple documents.

Parameters:
- documents: Array of document IDs
- method: One of:
  - set_correspondent: Set correspondent for documents
  - set_document_type: Set document type for documents
  - set_storage_path: Set storage path for documents
  - add_tag: Add a tag to documents
  - remove_tag: Remove a tag from documents
  - modify_tags: Add and/or remove multiple tags
  - delete: Delete documents
  - reprocess: Reprocess documents
  - set_permissions: Set document permissions
  - merge: Merge multiple documents
  - split: Split a document into multiple documents
  - rotate: Rotate document pages
  - delete_pages: Delete specific pages from a document
- Additional parameters based on method:
  - correspondent: ID for set_correspondent
  - document_type: ID for set_document_type
  - storage_path: ID for set_storage_path
  - tag: ID for add_tag/remove_tag
  - add_tags: Array of tag IDs for modify_tags
  - remove_tags: Array of tag IDs for modify_tags
  - permissions: Object for set_permissions with owner, permissions, merge flag
  - metadata_document_id: ID for merge to specify metadata source
  - delete_originals: Boolean for merge/split
  - pages: String for split "[1,2-3,4,5-7]" or delete_pages "[2,3,4]"
  - degrees: Number for rotate (90, 180, or 270)

Examples:
```typescript
// Add a tag to multiple documents
bulk_edit_documents({
  documents: [1, 2, 3],
  method: "add_tag",
  tag: 5
})

// Set correspondent and document type
bulk_edit_documents({
  documents: [4, 5],
  method: "set_correspondent",
  correspondent: 2
})

// Merge documents
bulk_edit_documents({
  documents: [6, 7, 8],
  method: "merge",
  metadata_document_id: 6,
  delete_originals: true
})

// Split document into parts
bulk_edit_documents({
  documents: [9],
  method: "split",
  pages: "[1-2,3-4,5]"
})

// Modify multiple tags at once
bulk_edit_documents({
  documents: [10, 11],
  method: "modify_tags",
  add_tags: [1, 2],
  remove_tags: [3, 4]
})

// Modify custom fields
bulk_edit_documents({
  documents: [12, 13],
  method: "modify_custom_fields",
  add_custom_fields: {
    "2": "שנה"
  }
})
```

#### post_document
Upload a new document to Paperless-NGX.

Exactly one of `url` (preferred) or `file` is required.

Parameters:
- url (preferred): HTTPS URL of the file, e.g. a file relay link from another MCP. Links on `RELAY_PUBLIC_HOST` are fetched internally via `RELAY_INTERN_URL`; other hosts must be public (no private/loopback/link-local addresses), max. 100 MB.
- file: Base64 encoded file content (only for small files without a URL)
- filename: Name of the file (required with `file`, optional with `url` – taken from `Content-Disposition` or the URL path)
- title (optional): Title for the document
- created (optional): DateTime when the document was created (e.g. "2024-01-19" or "2024-01-19 06:15:00+02:00")
- correspondent (optional): ID of a correspondent
- document_type (optional): ID of a document type
- storage_path (optional): ID of a storage path
- tags (optional): Array of tag IDs
- archive_serial_number (optional): Archive serial number
- custom_fields (optional): Array of custom field IDs

```typescript
post_document({
  file: "base64_encoded_content",
  filename: "invoice.pdf",
  title: "January Invoice",
  created: "2024-01-19",
  correspondent: 1,
  document_type: 2,
  tags: [1, 3],
  archive_serial_number: "2024-001",
  custom_fields: [1, 2]
})
```

### Tag Operations

#### list_tags
Get all tags.

```typescript
list_tags()
```

#### create_tag
Create a new tag.

Parameters:
- name: Tag name
- color (optional): Hex color code (e.g. "#ff0000")
- match (optional): Text pattern to match
- matching_algorithm (optional): Number between 0 and 6:
  0 - None
  1 - Any word
  2 - All words
  3 - Exact match
  4 - Regular expression
  5 - Fuzzy word
  6 - Automatic

```typescript
create_tag({
  name: "Invoice",
  color: "#ff0000",
  match: "invoice",
  matching_algorithm: 5
})
```

### Correspondent Operations

#### list_correspondents
Get all correspondents.

```typescript
list_correspondents()
```

#### create_correspondent
Create a new correspondent.

Parameters:
- name: Correspondent name
- match (optional): Text pattern to match
- matching_algorithm (optional): Number between 0 and 6:
  0 - None
  1 - Any word
  2 - All words
  3 - Exact match
  4 - Regular expression
  5 - Fuzzy word
  6 - Automatic

```typescript
create_correspondent({
  name: "ACME Corp",
  match: "ACME",
  matching_algorithm: 5
})
```

### Document Type Operations

#### list_document_types
Get all document types.

```typescript
list_document_types()
```

#### create_document_type
Create a new document type.

Parameters:
- name: Document type name
- match (optional): Text pattern to match
- matching_algorithm (optional): Number between 0 and 6:
  0 - None
  1 - Any word
  2 - All words
  3 - Exact match
  4 - Regular expression
  5 - Fuzzy word
  6 - Automatic

```typescript
create_document_type({
  name: "Invoice",
  match: "invoice total amount due",
  matching_algorithm: 1
})
```

### Custom Field Operations

#### list_custom_fields
Get all custom fields.

```typescript
list_custom_fields()
```

#### get_custom_field
Get a specific custom field by ID.

Parameters:
- id: Custom field ID

```typescript
get_custom_field({
  id: 1
})
```

#### create_custom_field
Create a new custom field.

Parameters:
- name: Custom field name
- data_type: One of "string", "url", "date", "boolean", "integer", "float", "monetary", "documentlink", "select"
- extra_data (optional): Extra data for the custom field, such as select options

```typescript
create_custom_field({
  name: "Invoice Number",
  data_type: "string"
})
```

#### update_custom_field
Update an existing custom field.

Parameters:
- id: Custom field ID
- name (optional): New custom field name
- data_type (optional): New data type
- extra_data (optional): Extra data for the custom field

```typescript
update_custom_field({
  id: 1,
  name: "Updated Invoice Number",
  data_type: "string"
})
```

#### delete_custom_field
Delete a custom field.

Parameters:
- id: Custom field ID

```typescript
delete_custom_field({
  id: 1
})
```

#### bulk_edit_custom_fields
Perform bulk operations on multiple custom fields.

Parameters:
- custom_fields: Array of custom field IDs
- operation: One of "delete"

```typescript
bulk_edit_custom_fields({
  custom_fields: [1, 2, 3],
  operation: "delete"
})
```

## Error Handling

The server will show clear error messages if:
- The Paperless-NGX URL or API token is incorrect
- The Paperless-NGX server is unreachable
- The requested operation fails
- The provided parameters are invalid

## Development

Want to contribute or modify the server? Here's what you need to know:

1. Clone the repository
2. Install dependencies:
```bash
npm install
```

3. Make your changes to server.js
4. Test locally:
```bash
node server.js http://localhost:8000 your-test-token
```

The server is built with:
- [litemcp](https://github.com/wong2/litemcp): A TypeScript framework for building MCP servers
- [zod](https://github.com/colinhacks/zod): TypeScript-first schema validation

## API Documentation

This MCP server implements endpoints from the Paperless-NGX REST API. For more details about the underlying API, see the [official documentation](https://docs.paperless-ngx.com/api/).

## Running the MCP Server

The MCP server can be run in two modes:

### 1. stdio (default)

This is the default mode. The server communicates over stdio, suitable for CLI and direct integrations.

```
npm run start -- <baseUrl> <token>
```

### 2. HTTP (Streamable HTTP Transport)

To run the server as an HTTP service, use the `--http` flag. You can also specify the port with `--port` (default: 3000). This mode requires [Express](https://expressjs.com/) to be installed (it is included as a dependency).

```
npm run start -- <baseUrl> <token> --http --port 3000
```

- The MCP API is available at `/mcp` on the specified port, and at `/sse` as an alias for connectors configured with that URL.
- Protocol revision 2026-07-28 is answered per request. The 2025 revisions keep sessions: `initialize` creates one, `GET` and `DELETE` work on an existing one, and `GET` without a session id returns 400.
- The old HTTP+SSE transport (`GET /sse` + `POST /messages`) is gone.

<details>
<summary>Docker Deployment</summary>

The MCP server can be deployed using Docker and Docker Compose. The Docker image automatically runs in HTTP mode (Streamable HTTP) on port 3000.

### OIDC token check

Bearer tokens (other than the static `MCP_API_KEY`) are introspected at `OIDC_INTROSPECTION_URL`. Only active access tokens whose `client_id` is in the allow-list are accepted. By default the list contains only `OIDC_CLIENT_ID`, so the MCP client has to sign in with that client. `OIDC_ALLOWED_CLIENT_IDS` (comma separated) replaces the default; include `OIDC_CLIENT_ID` in it if it should stay allowed.

### File relay

Files are exchanged as short-lived links via a central file relay instead of base64 in the chat (`download_document`, `paperless_file_link`, `bulk_download_documents` with `as_link`, `post_document` with `url`).

| Variable | Default | Purpose |
|---|---|---|
| `RELAY_INTERN_URL` | `http://file-relay:8000` | Relay inside the Docker network |
| `RELAY_INTERN_TOKEN` / `RELAY_INTERN_TOKEN_FILE` | – | Token for `POST /intern/ablegen`; without it the link tools return a clear error |
| `RELAY_PUBLIC_HOST` | `relay.bay-ram.de` | URLs on this host are fetched internally via `RELAY_INTERN_URL` |

In `docker-compose.yml` the token is mounted as Docker secret from `/mnt/apps/secrets/file-relay/intern_token` (`RELAY_INTERN_TOKEN_HOST_FILE`); `env-secrets.sh` turns `RELAY_INTERN_TOKEN_FILE` into `RELAY_INTERN_TOKEN`. The container must also join the relay network: `RELAY_NETWORK=link-relay-privat` (private instance, default) or `link-relay-geb` (GEB instance).

### Docker Compose Configuration

Create a `docker-compose.yml` file:

```yaml
services:
  paperless-mcp:
    container_name: paperless-mcp
    image: ghcr.io/baruchiro/paperless-mcp:latest
    environment:
      - PAPERLESS_URL=http://your-paperless-ngx-server:8000
      - PAPERLESS_API_KEY=your-paperless-api-key
      - PAPERLESS_PUBLIC_URL=https://paperless-ngx.yourpublicurl.com
    ports:
      - "3000:3000"
    restart: unless-stopped
```

Then run:
```bash
docker-compose up -d
```

### Using with Continue VS Code Extension

If you're using the [Continue VS Code extension](https://continue.dev/), you can configure it to use the Dockerized MCP server via Streamable HTTP.

Create or edit `.continue/mcpServers/paperless-mcp.yaml` at your workspace root:

```yaml
name: Paperless
version: 0.0.1
schema: v1
mcpServers:
  - name: Paperless
    type: streamable-http
    url: http://localhost:3000/mcp
```

**Notes:**
- Replace `localhost` with your Docker host's IP address or hostname if running on a remote server
- The Docker container handles authentication via environment variables, so no credentials are needed in the Continue config
- The MCP endpoint is available at `/mcp` on the configured port (default: 3000)

</details>

# Credits

This project is a fork of [nloui/paperless-mcp](https://github.com/nloui/paperless-mcp). Many thanks to the original author for their work. Contributions and improvements may be returned upstream.

## Debugging

To debug the MCP server in VS Code, use the following launch configuration:

```json
{
    "type": "node",
    "request": "launch",
    "name": "Debug Paperless MCP (HTTP, ts-node ESM)",
    "program": "${workspaceFolder}/node_modules/ts-node/dist/bin.js",
    "args": [
        "--esm",
        "src/index.ts",
        "--http",
        "--baseUrl",
        "http://your-paperless-instance:8000",
        "--token",
        "your-api-token",
        "--port",
        "3002"
    ],
    "env": {
        "NODE_OPTIONS": "--loader ts-node/esm",
    },
    "console": "integratedTerminal",
    "skipFiles": [
        "<node_internals>/**"
    ]
}
```

**Important:** Before debugging, uncomment the following line in `src/index.ts` (around line 175):

```typescript
// await new Promise((resolve) => setTimeout(resolve, 1000000));
```

This prevents the server from exiting immediately and allows you to set breakpoints and debug the code.
