"use client";

import { useMemo } from "react";
import qrcode from "qrcode-generator";

interface AddressQrProps {
  value: string;
  /** Short network hint shown as caption under the code. */
  caption?: string;
}

/**
 * Locally generated QR code for a public address. Nothing leaves the browser:
 * the code is rendered as an inline SVG from the address text only.
 */
export default function AddressQr({ value, caption = "Scan or copy the public address" }: AddressQrProps) {
  const svg = useMemo(() => {
    if (!value) return null;
    try {
      const qr = qrcode(0, "M");
      qr.addData(value);
      qr.make();
      return qr.createSvgTag({
        cellSize: 6,
        margin: 2,
        scalable: true,
      });
    } catch {
      return null;
    }
  }, [value]);

  if (!svg) return null;
  return (
    <figure className="wallet-qr">
      <div
        className="wallet-qr-code"
        role="img"
        aria-label={`QR code for public address ${value}`}
        // The SVG is generated locally from the validated address string.
        dangerouslySetInnerHTML={{ __html: svg }}
      />
      <figcaption>{caption}</figcaption>
    </figure>
  );
}
