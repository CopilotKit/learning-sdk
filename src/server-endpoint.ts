/** Validate the trusted host's configured endpoint before adding a credential. */
export function serverEndpoint(value: string, protocol: "https:" | "wss:"): string | undefined {
  if (!URL.canParse(value)) return undefined;
  const url = new URL(value);
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  const localProtocol = protocol === "wss:" ? "ws:" : "http:";
  if (
    (url.protocol !== protocol && !(loopback && url.protocol === localProtocol)) ||
    url.username ||
    url.password ||
    url.href.includes("?") ||
    url.href.includes("#")
  )
    return undefined;
  return url.href.replace(/\/+$/, "");
}
