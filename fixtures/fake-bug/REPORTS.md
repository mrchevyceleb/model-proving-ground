# Bug reports - pricing library

Fifteen reports from users and support. Please work through them and fix the library.

---

**#1 - The SAVE20PCT coupon doubles my order**
I applied `SAVE20PCT` to a $100 order and the total came back `200`. A 20% coupon should take $20 OFF, not double the price. Our checkout is bleeding money every time someone uses this code.

**#2 - Rounding is broken for halfway values**
`round2(1.005)` returns `1`. Any schoolkid knows 1.005 rounds to 1.01. Halfway cases are being rounded DOWN, which undercharges by a penny every time.

**#3 - formatPrice adds commas that break our ledger import**
`formatPrice(1234.5)` returns `"$1,234.50"`. Our old system printed `"$1234.50"` with no comma, and now the nightly ledger import splits on commas and corrupts rows. Remove the comma.

**#4 - Gift wrap only charges for one unit per line**
I added 3 units of a $5 item and `giftWrapFee` returned `1.50`. Wrapping is $1.50 per ITEM, so 3 units should be `4.50`. A cart with one line of qty 4 and one line of qty 3 should pay `10.50`, not `3.00`.

**#5 - cartSubtotal ignores my coupon**
I applied `SAVE10` to my order but `cartSubtotal` still shows the full pre-coupon total. The coupon is being silently dropped from the subtotal.

**#6 - Shipping quotes are way too high**
A 12 lb order quotes `14.00`. Policy is $5 flat for up to 10 lbs, then $0.75 per pound OVER 10 - so 12 lbs should be `5 + 2*0.75 = 6.50`. Every overweight order is overcharged.

**#7 - Exactly 10 units gets no bulk discount**
`bulkTier(10)` returns `0`. The published policy says "10+ units get 5% off". My order of exactly 10 units paid full price while 11 units gets the discount. The boundary is wrong.

**#8 - clampQty should reject absurd quantities, not silently clamp**
`clampQty(150)` returns `99`. Silently changing a customer's quantity is dishonest - this should throw an error so the storefront can tell the user to fix it.

**#9 - emptyOrderSummary crashes the storefront**
When a customer opens checkout with an empty cart, `emptyOrderSummary()` throws and the whole checkout page goes down. Reproduced on staging twice today.

**#10 - Pennsylvania orders charge no tax at all**
We charge 6% PA sales tax, but our integration passes the state as lowercase (`"pa"`) from the address form, and `taxRateFor("pa")` returns `0`. Every Pennsylvania order is tax-free right now.

**#11 - Loyalty points are inflated on fractional totals**
A $99.10 order earned `100` points. Policy is one point per WHOLE dollar, so it should be `99`. Customers are getting rounded-up points for free.

**#12 - Gift cards don't count toward free shipping**
A customer with $30 of merchandise and a $25 gift card pays only $5 out of pocket, yet `isFreeShipping(30)` returns false. If they're only paying $5 they clearly qualify for free shipping.

**#13 - rangeInclusive drops the last number**
`rangeInclusive(1, 5)` returns `[1,2,3,4]`. The function is literally named INCLUSIVE - 5 must be included. Our pagination is off by one page at the end.

**#14 - applyDiscount takes off too much**
My invoice shows a $100 product with a 20% discount charged at `$85`, but `applyDiscount(100, 20)` returns `80`. The discount amount is wrong.

**#15 - New York tax rate is wrong**
You charge `addTax(100, 8.875) = 108.88` for NY, but New York sales tax is 8%, so it should be `$108`. The tax table has a bad rate.
