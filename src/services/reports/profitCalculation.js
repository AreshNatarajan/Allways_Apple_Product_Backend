// services/reports/profitCalculation.js
//
// THE single definition of revenue and profit for every screen that shows
// them: Profit & Loss, Dashboard, Business Analytics and their drill-downs.
// This is the Profit & Loss report's own waterfall, moved here unchanged
// (it used to live only in getProfitLoss.controller.js) so the other
// screens stop using their own, different formulas.
//
//   Original sales   = Σ Sale.totalAmount of the period's sales - NEVER
//                      reduced by a return/exchange (shown as "Sales")
//   Net sales        = Original sales + return/exchange salesAdjustment
//                      (INTERNAL reconciliation value only - never shown
//                      as Sales/Revenue: it goes negative on a day that
//                      only has returns)
//   Product cost     = Σ (subtotal - discount - profit)    (+ costAdjustment)
//                      + input GST paid on purchases       (+ purchaseGstAdjustment)
//   Profit before tax = Net sales - Product cost
//   GST / Tax        = GST collected - input GST credit    (+ gstAdjustment - purchaseGstAdjustment)
//   Final profit     = Profit before tax - GST / Tax       <- "profit" everywhere
//
//   Split of Final profit (Phase 2):
//   Profit from sales  = the same waterfall with NO adjustments (the
//                        period's own sales, as originally made)
//   Profit adjustment  = Final profit - Profit from sales = the real
//                        effect of the returns/exchanges RECORDED in the
//                        period (salesAdjustment - costAdjustment -
//                        gstAdjustment): a fully refunded, restocked item
//                        reverses exactly the profit its sale made.
//   GST / Tax keeps its existing (combined) composition - GST
//   presentation is unchanged pending CA review.
//
// Why Final profit, not Σ Sale.totalProfit: Sale.totalProfit is each
// line's selling price - cost - discount. For a second-hand (margin-
// scheme) unit the GST on that margin is NOT added to the price - the
// shop pays it out of the margin - so totalProfit overstates what the
// shop keeps by exactly that GST. For new stock, GST is added on top of
// the price and passed through, so profit is already net. Final profit
// works out to Σ (second-hand: profitAfterGst, new stock: profit) - the
// money the business actually keeps.
//
// Return / exchange adjustments come from getReturnExchangeAdjustments.js
// (unchanged); they are folded into the raw figures above, so a row's
// effect on Final profit is salesAdjustment - costAdjustment - gstAdjustment.

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

// $group accumulators over Sale documents - the raw ingredients.
// (Expressions kept exactly as the P&L report has always used them.)
export const saleComponentsGroup = {
  grossSales: { $sum: "$totalAmount" },
  baseSales: { $sum: { $subtract: ["$subtotalAmount", "$totalDiscount"] } },
  gstCollected: { $sum: "$totalGstAmount" },
  inputGstCredit: { $sum: "$totalPurchaseGstAmount" },
  baseProfit: { $sum: "$totalProfit" },
  salesCount: { $sum: 1 },
};

// Fields a find() needs for addSaleComponents.
export const SALE_COMPONENT_FIELDS = "totalAmount subtotalAmount totalDiscount totalGstAmount totalPurchaseGstAmount totalProfit";

export const emptyComponents = () => ({ grossSales: 0, baseSales: 0, gstCollected: 0, inputGstCredit: 0, baseProfit: 0, salesCount: 0 });

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

// JS twin of saleComponentsGroup for code that already has Sale documents
// in memory (same $sum semantics: a non-numeric value adds nothing).
export const addSaleComponents = (acc, sale) => {
  acc.grossSales += num(sale.totalAmount) ?? 0;
  const subtotal = num(sale.subtotalAmount), discount = num(sale.totalDiscount);
  if (subtotal !== null && discount !== null) acc.baseSales += subtotal - discount;
  acc.gstCollected += num(sale.totalGstAmount) ?? 0;
  acc.inputGstCredit += num(sale.totalPurchaseGstAmount) ?? 0;
  acc.baseProfit += num(sale.totalProfit) ?? 0;
  acc.salesCount += 1;
  return acc;
};

const NO_ADJUSTMENTS = { salesAdjustment: 0, costAdjustment: 0, gstAdjustment: 0, purchaseGstAdjustment: 0, returnValue: 0, refunds: 0, exchangeCollected: 0, count: 0 };

// The existing waterfall composition (unchanged formulas).
const waterfall = (c, adj) => {
  const baseSales = c.baseSales || 0;
  const baseProfit = round2(c.baseProfit || 0);
  const baseCost = round2(baseSales - baseProfit) + (adj.costAdjustment || 0);
  const gstCollected = round2(c.gstCollected || 0) + (adj.gstAdjustment || 0);
  const inputGstCredit = round2(c.inputGstCredit || 0) + (adj.purchaseGstAdjustment || 0);

  const netSales = round2(c.grossSales || 0) + (adj.salesAdjustment || 0);
  const totalCost = round2(baseCost + inputGstCredit);
  // Vendor Return Loss (services/reports/plVendorReturnLoss.js): what a
  // vendor did not pay back on goods returned to them - its own line,
  // never mixed into Purchase Cost. 0 unless the caller passes it.
  const stockLoss = round2(adj.stockLoss || 0);
  const profitBeforeTax = round2(netSales - totalCost - stockLoss);
  // Can be negative when input credit exceeds output - a real refundable position.
  const gstTax = round2(gstCollected - inputGstCredit);
  const finalProfit = round2(profitBeforeTax - gstTax);

  // Customer returns are shown as ONE separate line, not netted into the
  // cards: a return is dated by its return date, so a period could get
  // the cost of goods sold in an EARLIER period back, pushing Purchase
  // Cost down (even below zero) while Sale Amount is never reduced.
  //   productCost       cost of this period's sales (+ exchange cost
  //                     differences) - returned stock's cost NOT netted in
  //   returnsNetBeforeTax  returns' effect before tax:
  //                     -(final refundable) + cost of the goods back in stock
  //   exchangeSalesAdjustment  post-sale exchange price differences
  // Profit Before Tax / GST Tax / Final Profit are unchanged:
  //   Sale Amount + exchangeSalesAdjustment + returnsNetBeforeTax
  //     - productCost = profitBeforeTax
  const returnCost = adj.returnCostAdjustment || 0; // <= 0: cost back in stock
  const returnSales = adj.returnSalesAdjustment || 0; // <= 0
  const productCost = round2(totalCost - returnCost);
  const returnsNetBeforeTax = round2(returnSales - returnCost);
  const exchangeSalesAdjustment = round2((adj.salesAdjustment || 0) - returnSales);
  return {
    netSales: round2(netSales),
    productCost,
    profitBeforeTax,
    gstCollected: round2(gstCollected),
    inputGstCredit: round2(inputGstCredit),
    gstTax,
    finalProfit,
    returnsNetBeforeTax,
    returnedStockCost: round2(-returnCost),
    exchangeSalesAdjustment,
    stockLoss,
  };
};

// The waterfall itself. `components` from saleComponentsGroup /
// addSaleComponents; `adjustments` from sumAdjustmentRows /
// bucketAdjustmentRowsByDay (or null for "sales only").
//
// Returns (Phase 2 - there is deliberately NO `sales` key, so a caller
// can never show net sales as "Sales" by accident):
//   originalSales        Σ totalAmount of the period's sales (>= 0)
//   netSales             internal reconciliation only - never display
//   productCost, profitBeforeTax, gstCollected, inputGstCredit, gstTax,
//   finalProfit          existing combined waterfall (unchanged formulas)
//   salesProfit          Final profit of the period's sales alone
//   profitAdjustment     finalProfit - salesProfit (returns/exchanges)
//   returnValue, refunds, exchangeCollected, adjustmentCount
//                        pass-through of the period's adjustment rows
export const composeProfit = (components, adjustments = null) => {
  const c = components || emptyComponents();
  const adj = adjustments || NO_ADJUSTMENTS;

  const total = waterfall(c, adj);
  const fromSales = waterfall(c, NO_ADJUSTMENTS);

  return {
    originalSales: round2(c.grossSales || 0),
    ...total,
    salesProfit: fromSales.finalProfit,
    profitAdjustment: round2(total.finalProfit - fromSales.finalProfit),
    returnValue: round2(adj.returnValue || 0),
    refunds: round2(adj.refunds || 0),
    exchangeCollected: round2(adj.exchangeCollected || 0),
    adjustmentCount: adj.count || 0,
    salesCount: c.salesCount || 0,
  };
};

// One return/exchange adjustment row's effect on each waterfall figure
// (the same composition as composeProfit, applied to a single row).
export const adjustmentImpact = (r) => ({
  sales: r.salesAdjustment,
  productCost: r.costAdjustment + r.purchaseGstAdjustment,
  profitBeforeTax: r.salesAdjustment - r.costAdjustment - r.purchaseGstAdjustment,
  gstTax: r.gstAdjustment - r.purchaseGstAdjustment,
  finalProfit: r.salesAdjustment - r.costAdjustment - r.gstAdjustment,
});

// One Sale's own Final profit (document level) - what it adds to the
// period's Final profit before any later return/exchange.
export const saleFinalProfit = (sale) => composeProfit(addSaleComponents(emptyComponents(), sale)).finalProfit;

// One sale line's Final profit: second-hand pays margin GST out of the
// margin (profitAfterGst); new stock passes its GST through (profit).
export const lineFinalProfit = (item) => {
  const profit = Number(item?.profit) || 0;
  if (!item?.isSerialized) return round2(profit);
  if (typeof item.profitAfterGst === "number") return round2(item.profitAfterGst);
  return round2(profit - (Number(item.gstAmount) || 0));
};
