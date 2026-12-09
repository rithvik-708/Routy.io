# Invoices

All amounts are integer cents.

1. A line's amount is quantity x unitCents reduced by its discountPct (an integer 0-100, default 0), rounded to the nearest cent with halves rounding up. Round once, after applying the discount.
2. The subtotal is the sum of the line amounts.
3. Tax is the sum of the amounts of the lines marked `taxable: true`, times the tax rate given in basis points (825 = 8.25%), rounded to the nearest cent with halves rounding up. Lines that are not taxable are not taxed.
4. The total is subtotal + tax.
