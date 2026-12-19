const ZONES: Record<string, number> = { AS: 1, EU: 2, NA: 3, SA: 4, OC: 5, AF: 6 };

/** Zone digit for a continent code. 0 means unknown (Antarctica included). */
export function zoneForContinent(continent: string | undefined): number {
  return (continent && ZONES[continent]) || 0;
}

/** The network an address belongs to: /24 for IPv4, /64 for IPv6. */
export function networkPrefix(ip: string | undefined): string {
  if (!ip) return "unknown";
  const v4 = ip.match(/^(?:::ffff:)?(\d+\.\d+\.\d+)\.\d+$/i);
  if (v4) return `${v4[1]}.0/24`;
  if (!ip.includes(":")) return "unknown";

  const [head = "", tail] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  const groups = [...left, ...Array<string>(zeros).fill("0"), ...right];
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}
