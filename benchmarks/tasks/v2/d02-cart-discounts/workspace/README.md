# cart

Pricing rules (all amounts are integer cents):

1. subtotal = sum of quantity × unit price over all items.
2. Discount codes are case-sensitive. An unknown code throws `Error("unknown code: <CODE>")`.
   A code listed more than once counts once.
3. Percentage codes do NOT stack: only the single largest percentage code applies.
4. The percentage discount is applied first (rounded to the nearest cent), then every
   fixed-amount code is subtracted. The discounted subtotal never goes below 0.
5. Tax is charged on the discounted subtotal at the region's rate, rounded to the nearest
   cent. An unknown region throws `Error("unknown region: <REGION>")`.
6. checkout() returns { subtotal, discount, tax, total } where discount = subtotal − discounted
   subtotal and total = discounted subtotal + tax.
