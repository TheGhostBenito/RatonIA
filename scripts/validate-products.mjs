#!/usr/bin/env node
/**
 * RatonIA · validación de catálogo (se ejecuta en GitHub Actions antes de publicar).
 * Un catálogo VACÍO es válido. Un catálogo con datos rotos falla el workflow.
 */

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { validateCatalog, REQUIRED_FIELDS } from "./product-schema.mjs";

const file = fileURLToPath(new URL("../data/products.json", import.meta.url));

async function main() {
  const raw = JSON.parse(await readFile(file, "utf8"));
  const products = raw.productos ?? raw.products ?? [];
  const result = validateCatalog(products);

  console.log(`🐭 Validando ${products.length} producto(s) en data/products.json`);
  console.log(`   Campos requeridos: ${REQUIRED_FIELDS.join(", ")}`);

  if (!result.ok) {
    console.error(`\n✗ Catálogo inválido (${result.errores.length} error/es):`);
    result.errores.forEach((error) => console.error(`  - ${error}`));
    console.error("\nNo se escribió ningún archivo. Corregí el JSON antes de continuar.");
    process.exitCode = 1;
    return;
  }

  console.log(`\n✓ OK: ${result.productosValidos.length} producto(s) válidos.`);
  if (!result.productosValidos.length) {
    console.log("  · Catálogo vacío: la app mostrará el aviso para cargar productos reales.");
  }
}

main().catch((error) => {
  console.error("✗ Error leyendo products.json:", error.message);
  process.exitCode = 1;
});
