# Azure Document Intelligence

OCR for the documents HaulQ cannot read for free. Optional: with these variables
unset the pipeline still reads digital PDFs, and scans simply wait.

## Why it is optional, and usually unused

Most rate confirmations are digital PDFs — a broker's TMS generated the file, so
the words are already in it as text. `documents/pdf-text.ts` inflates the content
streams and returns them, at no cost and with no network call. The phrase rules
in `@haulq/contracts` then read the document's own printed title, and the
labelled-value rules read the rate.

Azure is for the other pile: photographs of signed BOLs, faxed scale tickets,
scanned PDFs with no text layer. `ChainedDocumentReader` runs the free pass
first, so those are the only documents it ever sees.

## Setting it up

1. Azure portal → **Create a resource** → *Document Intelligence* (the
   single-service resource; the AI Foundry multi-service one also works).
2. Pick a region close to where the API runs. Every page round-trips.
3. Choose the **F0 (free)** pricing tier while building. 500 pages per month,
   free permanently, and independent of any trial credit — so development does
   not run against a clock. Move to S0 when a real carrier is uploading.
4. On the resource's **Keys and Endpoint** blade, copy `KEY 1` and the endpoint.

Then in Doppler, alongside the `R2_*` set:

```
AZURE_DI_ENDPOINT   https://<resource-name>.cognitiveservices.azure.com
AZURE_DI_KEY        <KEY 1>
```

Both must be present or neither is used. On boot the API logs which readers are
active:

```
document reader ready  { readers: "local-pdf-text+azure-di/prebuilt-read/2024-11-30", ocr: true }
```

With Azure unset it says so explicitly, and names the variables to set. That line
exists because "nothing is being extracted from scans" and "the Azure key never
reached this deploy" are otherwise the same symptom, and the pipeline runs
asynchronously so nobody is watching when it happens.

## The model is `prebuilt-read`, on purpose

Read is the cheapest model Azure offers and it returns the only thing this
pipeline wants: the words on the page. `prebuilt-layout` adds tables, selection
marks and bounding boxes at a large multiple of the price, and none of that
output would be used — classification and extraction are text-only and already
tested against text from the local reader.

Changing the model is a one-line constant in `documents/azure-reader.ts`. It
should be a decision, not a default that drifted.

## What the client does

`POST {endpoint}/documentintelligence/documentModels/prebuilt-read:analyze`
with `{ "base64Source": ... }` returns **202** and an `Operation-Location`
header, which is polled until the operation settles. Text arrives at
`analyzeResult.content`, page count at `analyzeResult.pages.length`.

Two failure modes, kept apart deliberately:

| What happened | Response | Why |
|---|---|---|
| 5xx, 429, timeout, dead socket | **throws** | The outbox retries with backoff. Azure was busy. |
| Azure ran and reported failure | **`text: null`** | Retrying cannot make a blank page legible. It just spends the quota. |

A stuck operation is abandoned at `timeoutMs` (default 120s) rather than waited
on forever. An unbounded wait holds the outbox lease open until it expires, the
message is redelivered to another consumer, and a second analysis of the same
page begins — paying twice to wait twice.

## Testing

`azure-reader.test.ts` runs a stub Azure on localhost rather than mocking
`fetch`, so the request that goes out is a real serialised request. It asserts
the path, the subscription-key header, that `base64Source` round-trips the bytes
intact, the polling loop, both failure modes, the timeout, and that a document
the local reader could handle never reaches Azure at all.

What it cannot prove is that the shapes match the live service. The request path,
the `Operation-Location` handshake and the `analyzeResult.content` location come
from Microsoft's REST reference for `2024-11-30`. **The first call against real
Azure is still the first call against real Azure** — expect to check the log line
above and one document's `extractorVersion` after the first deploy.

## Cost note

Billing is per page. The chain means a carrier importing ninety days of digital
rate confirmations costs nothing, and only their photographed PODs and scanned
scale tickets reach Azure. Before raising the upload limit or adding a bulk
intake path, re-check what proportion of documents fall through the free pass —
that ratio is the whole cost model.
