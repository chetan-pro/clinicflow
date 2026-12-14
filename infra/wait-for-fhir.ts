// Waits until the FHIR server answers, then checks it speaks FHIR R4.
const url = "http://localhost:8080/fhir/metadata";
const deadline = Date.now() + 3 * 60_000;

async function readFhirVersion(): Promise<string | undefined> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { fhirVersion?: string };
    return body.fhirVersion;
  } catch {
    return undefined; // still starting
  }
}

let version = await readFhirVersion();
while (version === undefined && Date.now() < deadline) {
  console.log("Waiting for the FHIR server...");
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  version = await readFhirVersion();
}

if (version === undefined) {
  console.error(`No answer from ${url} after 3 minutes. See: docker compose logs fhir`);
  process.exit(1);
}
if (!version.startsWith("4.0")) {
  console.error(`Expected FHIR R4 (4.0.x) but the server reports ${version}`);
  process.exit(1);
}
console.log(`FHIR server is ready (version ${version})`);
