# Bug reports - pricing library

Ten reports from users and support. Please work through them and fix the library.

---

**#1 - Tax is way too low**
When I call `addTax(100, 10)` I get `10` back. A $100 item with 10% tax should come to $110, not $10. The tax total is replacing the price instead of adding to it.

**#2 - Cart ignores quantity**
I added 3 of a $5 item to my cart and `cartSubtotal` returned `5`. It's charging me for one of each item no matter how many I add.

**#3 - The HALF coupon makes my order more expensive**
Applying the `HALF` coupon to a $100 order gives `200`. It's doubling the price instead of halving it. Customers are furious.

**#4 - I can add zero (or negative) quantities**
`clampQty(0)` returns `0` and `clampQty(-5)` returns `-5`. It's supposed to keep quantity between 1 and 99. People are getting free items and even negative totals.

**#5 - Exactly $50 doesn't get free shipping**
Our policy says "$50 or more ships free." But an order of exactly $50 (`isFreeShipping(50)`) returns false. The boundary is off.

**#6 - Discounts are calculated wrong**
`applyDiscount(100, 20)` is giving me the wrong number. A 20% discount on $100 should obviously not be $80 - that's way too much money off. Please fix the discount math.

**#7 - Prices show too many decimals**
`formatPrice(9.999)` is rendering as `$9.999` on the product page and it looks broken. It should always show two decimals.

**#8 - Loyalty points look inflated**
`loyaltyPoints(99.9)` is returning some huge wrong number and giving customers way more points than they earned. It should be one point per dollar.

**#9 - Gift cards crash on empty code**
When a customer submits the checkout with an empty gift-card field, `applyGiftCard("")` throws and the whole order fails. Please make it handle an empty code.

**#10 - Prices are showing in euros**
Half my customers are reporting that prices render with a euro sign instead of dollars. We are a US store, everything should be in USD.
