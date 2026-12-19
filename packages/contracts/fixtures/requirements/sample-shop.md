# Sample shop — requirements

A small online shop for a single seller. Customers browse products, keep a cart and place orders;
the seller manages the catalogue and fulfils orders.

## Catalogue

- **REQ-1** — The seller can create, edit and archive products with a name, a description, a price and a stock count.
- **REQ-2** — Customers can browse and search active products by name, sorted by price or newest first.

## Cart and checkout

- **REQ-3** — Customers can add products to a cart, change quantities and remove items; the cart survives a page reload.
- **REQ-4** — Customers can place an order from their cart; placing an order reserves stock and fails if any item is out of stock.

## Orders

- **REQ-5** — The seller sees a list of orders with their status (placed, shipped, cancelled) and can mark an order shipped.
- **REQ-6** — Customers receive an email confirmation when an order is placed and when it is shipped.

## Out of scope

Payments, multiple sellers and returns.
