const mongoose = require('mongoose');
const StockBalance = require("../models/StockBalanceModule");
const InventoryTransaction = require("../models/InventoryTransactionModule");
const StockInHeader = require("../models/StockInHeaderModule");
const StockInItem = require("../models/StockInItemModule");
const StockOutItem = require("../models/StockOutItemModule");
const StockOutHeader = require("../models/StockOutHeaderModule");
const Product = require("../models/ProductModule");
const Sequence = require("../models/SequenceModule");
const recalculateRunningBalances = require("../utils/recalculateRunningBalances");
const { recordSellingPriceChangeIfModified } = require("../utils/sellingPriceHistoryHelper");
const {
    normalizeExpiryDate,
    buildStockBalanceFilter,
    findMatchingStockBalance
} = require("../utils/stockBalanceHelper");

const isAdminRole = (role) => ['admin', 'superadmin'].includes((role || '').toLowerCase());

const getPreviewStockInDocNo = async (session = null) => {
    let query = StockInHeader.findOne({ docNo: { $exists: true, $ne: null } }).sort({ docNo: -1 }).select('docNo');
    if (session) query = query.session(session);
    const maxHeader = await query.lean();
    const maxHeaderDocNo = (maxHeader && !isNaN(Number(maxHeader.docNo))) ? Number(maxHeader.docNo) : 0;

    let seqQuery = Sequence.findById("stockInDocument");
    if (session) seqQuery = seqQuery.session(session);
    const seqDoc = await seqQuery.lean();
    const currentSeq = (seqDoc && !isNaN(Number(seqDoc.seq))) ? Number(seqDoc.seq) : 0;

    return Math.max(maxHeaderDocNo, currentSeq) + 1;
};

const reserveNextStockInDocNo = async (session = null) => {
    let maxHeaderQuery = StockInHeader.findOne({ docNo: { $exists: true, $ne: null } }).sort({ docNo: -1 }).select('docNo');
    if (session) maxHeaderQuery = maxHeaderQuery.session(session);
    const maxHeader = await maxHeaderQuery.lean();
    const maxHeaderDocNo = (maxHeader && !isNaN(Number(maxHeader.docNo))) ? Number(maxHeader.docNo) : 0;

    const seqDoc = await Sequence.findOneAndUpdate(
        { _id: "stockInDocument" },
        { $inc: { seq: 1 } },
        { new: true, upsert: true, setDefaultsOnInsert: true, session }
    );
    let nextDocNo = Number(seqDoc.seq);

    if (maxHeaderDocNo >= nextDocNo) {
        nextDocNo = maxHeaderDocNo + 1;
        await Sequence.findOneAndUpdate(
            { _id: "stockInDocument" },
            { $set: { seq: nextDocNo } },
            { upsert: true, session }
        );
    }
    return nextDocNo;
};

async function resolveSellingPriceForStockIn(productId, adminSellingPrice) {
    if (adminSellingPrice != null && !Number.isNaN(adminSellingPrice)) {
        return adminSellingPrice;
    }
    const productDoc = await Product.findById(productId).select('sellingPrice');
    if (productDoc?.sellingPrice && productDoc.sellingPrice > 0) return productDoc.sellingPrice;
    const latestItem = await StockInItem.findOne({ productId })
        .sort({ createdAt: -1 })
        .select('sellingPrice purchasingPrice');
    if (latestItem?.sellingPrice != null) return latestItem.sellingPrice;
    return 0;
}

const updateStockBalanceAndTransaction = async ({
    productId,
    locationId = null,
    batchNumber = "",
    expiry = null,
    quantityDelta,
    unitCost = 0,
    sellingPrice = 0,
    transactionType = "STOCK_IN",
    referenceType = "StockIn",
    referenceId,
    docNo,
    createdBy,
    date = null,
    remarks = "",
    session = null
}) => {
    const normalizedExpiry = normalizeExpiryDate(expiry);
    const cleanBatch = (batchNumber || "").trim();

    let balance = await findMatchingStockBalance(productId, normalizedExpiry, cleanBatch, locationId, session);
    const previousBalance = balance ? Number(balance.quantity || 0) : 0;
    const newBalance = previousBalance + Number(quantityDelta);

    let effectivePrice = sellingPrice;
    if (!effectivePrice || effectivePrice <= 0) {
        const prod = await Product.findById(productId).session(session);
        if (prod && prod.sellingPrice > 0) {
            effectivePrice = prod.sellingPrice;
        }
    }

    if (!balance) {
        balance = new StockBalance({
            productId: new mongoose.Types.ObjectId(String(productId)),
            locationId: locationId ? new mongoose.Types.ObjectId(String(locationId)) : null,
            batchNumber: cleanBatch,
            expiry: normalizedExpiry,
            quantity: Math.max(0, newBalance),
            purchasingPrice: unitCost,
            sellingPrice: effectivePrice || 0
        });
    } else {
        balance.quantity = Math.max(0, newBalance);
        if (normalizedExpiry) balance.expiry = normalizedExpiry;
        balance.batchNumber = cleanBatch;
        if (unitCost) balance.purchasingPrice = unitCost;
        if (effectivePrice) balance.sellingPrice = effectivePrice;
    }
    await balance.save(session ? { session } : {});

    const txn = new InventoryTransaction({
        productId,
        stockBalanceId: balance._id,
        locationId,
        batchNumber: cleanBatch,
        expiry: normalizedExpiry,
        quantityDelta,
        previousBalance,
        newBalance: Math.max(0, newBalance),
        unitCost,
        sellingPrice: effectivePrice || sellingPrice,
        transactionType,
        referenceType,
        referenceId,
        docNo,
        createdBy,
        date: date ? new Date(date) : new Date(),
        remarks
    });
    await txn.save(session ? { session } : {});

    return { previousBalance, newBalance, balance };
};

const updateStockInItemHelper = async ({
    item,
    productId,
    quantity,
    purchasingPrice,
    sellingPrice,
    expiry,
    remarks,
    docNo,
    reqUser,
    session = null,
    skipRecalc = false
}) => {
    const oldProductId = String(item.productId?._id || item.productId);
    const newProductId = (productId && String(productId) !== '') ? String(productId) : oldProductId;
    const productChanged = oldProductId !== newProductId;

    const oldQty = Number(item.quantity || 0);
    const oldExpiry = item.expiry ? new Date(item.expiry) : null;

    const newQty = quantity !== undefined ? Number(quantity) : oldQty;
    const newExpiry = expiry ? new Date(expiry) : oldExpiry;
    const newPurchasingPrice = purchasingPrice !== undefined ? Number(purchasingPrice) : item.purchasingPrice;
    const newSellingPrice = sellingPrice !== undefined ? Number(sellingPrice) : item.sellingPrice;
    const newRemarks = remarks !== undefined ? remarks : item.remarks;

    const expiryChanged = oldExpiry?.getTime() !== newExpiry?.getTime();
    const qtyChanged = oldQty !== newQty;
    const priceChanged = item.purchasingPrice !== newPurchasingPrice || item.sellingPrice !== newSellingPrice;

    if (productChanged || expiryChanged || qtyChanged || priceChanged || remarks !== undefined) {
        // 1. Deduct old quantity from old product/expiry StockBalance batch
        if (oldExpiry) {
            let oldBalance = await findMatchingStockBalance(oldProductId, oldExpiry, item.batchNumber, item.locationId, session);
            if (oldBalance) {
                oldBalance.quantity = Math.max(0, (oldBalance.quantity || 0) - oldQty);
                await oldBalance.save(session ? { session } : {});
            }
        }

        // 2. Find or create StockBalance for new product and new expiry date
        const normalizedNewExpiry = normalizeExpiryDate(newExpiry);
        const cleanBatch = (item.batchNumber || "").trim();
        let newBalance = await findMatchingStockBalance(newProductId, normalizedNewExpiry, cleanBatch, item.locationId, session);

        if (!newBalance) {
            newBalance = new StockBalance({
                productId: newProductId,
                expiry: normalizedNewExpiry,
                batchNumber: cleanBatch,
                quantity: newQty,
                purchasingPrice: newPurchasingPrice,
                sellingPrice: newSellingPrice
            });
        } else {
            newBalance.quantity = (newBalance.quantity || 0) + newQty;
            if (normalizedNewExpiry) newBalance.expiry = normalizedNewExpiry;
            newBalance.batchNumber = cleanBatch;
            newBalance.purchasingPrice = newPurchasingPrice;
            newBalance.sellingPrice = newSellingPrice;
        }
        await newBalance.save(session ? { session } : {});

        // 3. Update related InventoryTransactions for this StockInItem
        await InventoryTransaction.updateMany(
            { referenceId: item._id },
            {
                $set: {
                    productId: newProductId,
                    expiry: newExpiry,
                    quantityDelta: newQty,
                    unitCost: newPurchasingPrice,
                    sellingPrice: newSellingPrice,
                    remarks: newRemarks
                }
            },
            session ? { session } : {}
        );

        // 4. Synchronize selling price across Product, StockBalance, StockOutItem & InventoryTransaction records for this batch
        if (priceChanged && newSellingPrice > 0) {
            await Product.findByIdAndUpdate(newProductId, { sellingPrice: newSellingPrice }, session ? { session } : {});
            await StockBalance.updateMany(
                { productId: newProductId },
                { $set: { sellingPrice: newSellingPrice } },
                session ? { session } : {}
            );

            // Synchronize matching StockOutItem records and update line totals and header totals
            let itemQuery = StockOutItem.find({ productId: newProductId, expiry: newExpiry });
            if (session) itemQuery = itemQuery.session(session);
            const affectedItems = await itemQuery;

            const affectedHeaderIds = new Set();
            for (const outItem of affectedItems) {
                const qty = Number(outItem.quantity || 0);
                const discPct = Number(outItem.discountPercentage || 0);
                const itemTotal = Math.round((qty * newSellingPrice) * 100) / 100;
                const discountAmount = discPct > 0
                    ? Math.round((itemTotal * discPct / 100) * 100) / 100
                    : (outItem.discountAmount ? Math.min(itemTotal, Math.round(Number(outItem.discountAmount) * 100) / 100) : 0);
                const netTotal = Math.round((itemTotal - discountAmount) * 100) / 100;

                outItem.sellingPrice = newSellingPrice;
                outItem.itemTotal = itemTotal;
                outItem.discountAmount = discountAmount;
                outItem.netTotal = netTotal;
                await outItem.save(session ? { session } : {});

                if (outItem.stockOutHeaderId) {
                    affectedHeaderIds.add(String(outItem.stockOutHeaderId));
                }
            }

            for (const headerId of affectedHeaderIds) {
                const header = await StockOutHeader.findById(headerId).session(session);
                if (header) {
                    const hItems = await StockOutItem.find({ stockOutHeaderId: header._id }).session(session);
                    const subTotal = hItems.reduce((sum, i) => {
                        const q = Number(i.quantity || 0);
                        const p = Number(i.sellingPrice || 0);
                        return sum + Math.round(q * p * 100) / 100;
                    }, 0);
                    const totalDiscount = hItems.reduce((sum, i) => {
                        const q = Number(i.quantity || 0);
                        const p = Number(i.sellingPrice || 0);
                        const gross = Math.round(q * p * 100) / 100;
                        const dPct = Number(i.discountPercentage || 0);
                        const dAmt = (i.discountAmount !== undefined && i.discountAmount !== null && dPct === 0)
                            ? Number(i.discountAmount)
                            : Math.round(gross * dPct / 100 * 100) / 100;
                        return sum + dAmt;
                    }, 0);
                    header.subTotal = Math.round(subTotal * 100) / 100;
                    header.totalDiscount = Math.round(totalDiscount * 100) / 100;
                    header.grandTotal = Math.round((subTotal - totalDiscount) * 100) / 100;
                    await header.save(session ? { session } : {});
                }
            }

            await InventoryTransaction.updateMany(
                { productId: newProductId, expiry: newExpiry },
                { $set: { sellingPrice: newSellingPrice } },
                session ? { session } : {}
            );
        }

        // 5. Update StockInItem record
        item.productId = newProductId;
        item.quantity = newQty;
        item.expiry = newExpiry;
        item.purchasingPrice = newPurchasingPrice;
        item.sellingPrice = newSellingPrice;
        item.remarks = newRemarks;
        await item.save(session ? { session } : {});

        // 6. Recalculate running balances
        if (!skipRecalc) {
            if (productChanged) {
                await recalculateRunningBalances(oldProductId, session);
            }
            await recalculateRunningBalances(newProductId, session);
        }
        return [oldProductId, newProductId];
    }
    return [];
};

const stockInController = {

    async stockIn(req, res) {
        const executeStockInTx = async (session) => {
            const { items, entries, docNo, date, remarks } = req.body || {};

            let rawEntries = [];
            if (Array.isArray(items) && items.length > 0) {
                rawEntries = items;
            } else if (Array.isArray(entries) && entries.length > 0) {
                rawEntries = entries;
            } else {
                rawEntries = [req.body];
            }

            if (rawEntries.length === 0) {
                throw new Error("No stock in entries provided");
            }

            const userIsAdmin = isAdminRole(req.user?.role);

            const processedEntries = [];
            for (let i = 0; i < rawEntries.length; i++) {
                const entry = rawEntries[i];
                let { productName, productId, supplierId, supplier, supplierDocNo, quantity, purchasingPrice, sellingPrice, expiry, unit, remarks: entryRemarks } = entry;

                const actualSupplierId = supplierId || supplier;
                if (!productName || !productId || !actualSupplierId || !supplierDocNo || !quantity || !expiry || !unit) {
                    throw new Error(`Fill all required fields for entry #${i + 1}`);
                }

                let parsedPurchasing = 0;
                if (purchasingPrice != null && purchasingPrice !== '') {
                    parsedPurchasing = parseFloat(purchasingPrice);
                    if (Number.isNaN(parsedPurchasing)) {
                        throw new Error(`Invalid purchasing price for entry #${i + 1}`);
                    }
                } else if (userIsAdmin) {
                    throw new Error(`Purchasing price is required for admin in entry #${i + 1}`);
                }

                let parsedSelling = null;
                if (userIsAdmin && sellingPrice != null && sellingPrice !== '') {
                    parsedSelling = parseFloat(sellingPrice);
                    if (Number.isNaN(parsedSelling)) {
                        throw new Error(`Invalid selling price for entry #${i + 1}`);
                    }
                } else if (!userIsAdmin && sellingPrice != null && sellingPrice !== '') {
                    throw new Error(`Only admin can set selling price in entry #${i + 1}`);
                }

                parsedSelling = await resolveSellingPriceForStockIn(
                    productId,
                    userIsAdmin ? parsedSelling : null
                );

                const parsedQty = parseInt(quantity, 10);
                if (Number.isNaN(parsedQty) || parsedQty <= 0) {
                    throw new Error(`Invalid quantity for entry #${i + 1}`);
                }

                processedEntries.push({
                    productName,
                    productId,
                    supplierId: actualSupplierId,
                    supplierDocNo: String(supplierDocNo).trim(),
                    quantity: parsedQty,
                    purchasingPrice: parsedPurchasing,
                    sellingPrice: parsedSelling,
                    expiry: normalizeExpiryDate(expiry),
                    batchNumber: (entry.batchNumber || "").trim(),
                    unit,
                    remarks: entryRemarks || remarks || ""
                });
            }

            let requestedDocNo = Number(docNo || rawEntries[0]?.docNo);
            let header = null;
            let parsedDocNo = null;

            if (requestedDocNo && !Number.isNaN(requestedDocNo)) {
                let findHeaderQuery = StockInHeader.findOne({ docNo: requestedDocNo });
                if (session) findHeaderQuery = findHeaderQuery.session(session);
                header = await findHeaderQuery;
            }

            if (!header) {
                parsedDocNo = (requestedDocNo && !Number.isNaN(requestedDocNo)) ? requestedDocNo : await reserveNextStockInDocNo(session);

                let checkQuery = StockInHeader.findOne({ docNo: parsedDocNo });
                if (session) checkQuery = checkQuery.session(session);
                const existing = await checkQuery;

                if (existing) {
                    parsedDocNo = await reserveNextStockInDocNo(session);
                }

                const firstEntry = processedEntries[0];
                const headerData = {
                    docNo: parsedDocNo,
                    supplierDocNo: firstEntry.supplierDocNo || "",
                    supplier: firstEntry.supplierId || null,
                    date: date ? new Date(date) : new Date(),
                    remarks: remarks || firstEntry.remarks || "",
                    createdBy: req.user?._id || null,
                    createdByRole: req.user?.role || "user"
                };

                if (session) {
                    const createdArr = await StockInHeader.create([headerData], { session });
                    header = createdArr[0];
                } else {
                    header = await StockInHeader.create(headerData);
                }

                await Sequence.findOneAndUpdate(
                    { _id: "stockInDocument" },
                    { $max: { seq: parsedDocNo } },
                    { upsert: true, session: session || undefined }
                );
            } else {
                parsedDocNo = header.docNo;
                await Sequence.findOneAndUpdate(
                    { _id: "stockInDocument" },
                    { $max: { seq: parsedDocNo } },
                    { upsert: true, session: session || undefined }
                );
            }

            const createdItems = [];
            for (const entry of processedEntries) {
                const itemData = {
                    stockInHeaderId: header._id,
                    productId: entry.productId,
                    supplier: entry.supplierId,
                    supplierDocNo: entry.supplierDocNo,
                    quantity: entry.quantity,
                    purchasingPrice: entry.purchasingPrice,
                    sellingPrice: entry.sellingPrice,
                    expiry: entry.expiry,
                    batchNumber: entry.batchNumber || "",
                    unit: entry.unit,
                    remarks: entry.remarks
                };

                let item;
                if (session) {
                    const itemArr = await StockInItem.create([itemData], { session });
                    item = itemArr[0];
                } else {
                    item = await StockInItem.create(itemData);
                }

                await updateStockBalanceAndTransaction({
                    productId: entry.productId,
                    quantityDelta: entry.quantity,
                    unitCost: entry.purchasingPrice,
                    sellingPrice: entry.sellingPrice,
                    expiry: entry.expiry,
                    batchNumber: entry.batchNumber || "",
                    transactionType: "STOCK_IN",
                    referenceType: "StockIn",
                    referenceId: item._id,
                    docNo: parsedDocNo,
                    createdBy: req.user?._id,
                    date: header.date,
                    remarks: entry.remarks || "Stock In",
                    session
                });

                if (entry.sellingPrice != null && entry.sellingPrice > 0) {
                    await recordSellingPriceChangeIfModified({
                        productId: entry.productId,
                        newSellingPrice: entry.sellingPrice,
                        source: "Stock In",
                        expiryDate: entry.expiry,
                        userObj: req.user,
                        session
                    });
                }

                createdItems.push(item);
            }

            // Recalculate running balances for all touched products
            const touchedProductIds = new Set(processedEntries.map(e => String(e.productId)));
            for (const pId of touchedProductIds) {
                await recalculateRunningBalances(pId, session);
            }

            return { header, items: createdItems, docNo: parsedDocNo };
        };

        try {
            const session = await mongoose.startSession();
            let useTransaction = true;
            try {
                session.startTransaction();
            } catch (e) {
                useTransaction = false;
                session.endSession();
            }

            if (useTransaction) {
                try {
                    const result = await executeStockInTx(session);
                    await session.commitTransaction();
                    session.endSession();
                    return res.status(200).json({ msg: "success", result: result.items[0], docNo: result.docNo, header: result.header, items: result.items });
                } catch (txError) {
                    await session.abortTransaction();
                    session.endSession();

                    const errorMsg = txError.message || '';
                    const isTxUnsupported = errorMsg.includes('replica set') ||
                        errorMsg.includes('Transaction numbers') ||
                        errorMsg.includes('does not support') ||
                        txError.code === 20 ||
                        txError.codeName === 'IllegalOperation';

                    if (isTxUnsupported) {
                        console.warn('⚠️ MongoDB transaction unsupported. Retrying without transaction.');
                        const result = await executeStockInTx(null);
                        return res.status(200).json({ msg: "success", result: result.items[0], docNo: result.docNo, header: result.header, items: result.items });
                    } else {
                        throw txError;
                    }
                }
            } else {
                const result = await executeStockInTx(null);
                return res.status(200).json({ msg: "success", result: result.items[0], docNo: result.docNo, header: result.header, items: result.items });
            }
        } catch (err) {
            console.error("Stock in transaction error:", err);
            return res.status(500).json({ msg: "error", error: err.message });
        }
    },

    async stockInAgainByDocNo(req, res) {
        return stockInController.stockIn(req, res);
    },

    async getStockInDocNo(req, res) {
        try {
            const nextDocNo = await getPreviewStockInDocNo();
            return res.status(200).json({ msg: "success", result: [{ docNo: nextDocNo }] });
        } catch (err) {
            return res.status(500).json({ msg: "error", error: err.message });
        }
    },

    async getStockInByDocNo(req, res) {
        try {
            const { docNo } = req.body || {};
            if (!docNo) return res.status(400).send("docNo required");

            const header = await StockInHeader.findOne({ docNo: Number(docNo) })
                .populate("supplier")
                .populate("createdBy", "userName role");

            if (!header) return res.status(404).send("Document not found");

            const items = await StockInItem.find({ stockInHeaderId: header._id })
                .populate("productId", "name companyName type unit")
                .populate("supplier");

            const formatted = [{
                _id: { docNo: header.docNo },
                doc: items.map(item => ({
                    _id: item._id,
                    name: item.productId?.name || "",
                    companyName: item.productId?.companyName || item.companyName || "",
                    supplier: item.supplier || header.supplier,
                    supplierDocNo: item.supplierDocNo || header.supplierDocNo || "",
                    product: item.productId,
                    productId: item.productId?._id || item.productId,
                    quantity: item.quantity,
                    unit: item.unit || item.productId?.unit || "",
                    purchasingPrice: item.purchasingPrice,
                    sellingPrice: item.sellingPrice,
                    prevQuantity: 0,
                    expiry: item.expiry,
                    createdAt: item.createdAt
                }))
            }];

            return res.status(200).json({ msg: "success", result: formatted });
        } catch (err) {
            return res.status(500).json({ msg: "error", error: err.message });
        }
    },

    async getStockInDocs(req, res) {
        try {
            const headers = await StockInHeader.find({})
                .populate("supplier")
                .populate("createdBy", "userName")
                .sort({ docNo: -1 })
                .lean();

            const docs = await Promise.all(headers.map(async (h) => {
                const items = await StockInItem.find({ stockInHeaderId: h._id })
                    .populate("supplier")
                    .lean();
                const totalQuantity = items.reduce((sum, i) => sum + (i.quantity || 0), 0);
                const uniqueProducts = new Set(items.map(i => String(i.productId)));
                return {
                    _id: h._id,
                    docNo: h.docNo,
                    supplierDocNo: h.supplierDocNo || (items[0]?.supplierDocNo || ""),
                    supplier: h.supplier || (items[0]?.supplier || null),
                    date: h.date || h.createdAt,
                    createdAt: h.createdAt,
                    createdBy: h.createdBy ? { _id: h.createdBy._id, userName: h.createdBy.userName } : null,
                    totalProducts: Array.from(uniqueProducts).length,
                    totalQuantity,
                    items
                };
            }));

            return res.status(200).json({ msg: "success", result: docs });
        } catch (err) {
            return res.status(500).json({ msg: "error", error: err.message });
        }
    },

    async getAllStockInBulk(req, res) {
        try {
            const [headers, rawItems] = await Promise.all([
                StockInHeader.find({})
                    .populate("supplier", "name")
                    .populate("createdBy", "userName role")
                    .sort({ docNo: -1 })
                    .lean(),
                StockInItem.find({})
                    .populate("productId", "name companyName type unit sellingPrice purchasingPrice")
                    .populate("supplier", "name")
                    .sort({ createdAt: 1 })
                    .lean()
            ]);

            const headerMap = new Map();
            headers.forEach((h) => headerMap.set(String(h._id), h));

            const flatItems = [];
            let totalQuantity = 0;
            let totalValue = 0;
            const docStatsMap = new Map();

            rawItems.forEach((item) => {
                const header = headerMap.get(String(item.stockInHeaderId));
                if (!header) return;

                const prod = item.productId && typeof item.productId === 'object' ? item.productId : null;
                const supp = item.supplier && typeof item.supplier === 'object'
                    ? item.supplier
                    : (header.supplier && typeof header.supplier === 'object' ? header.supplier : null);

                const qty = Number(item.quantity || 0);
                const purch = Number(item.purchasingPrice || 0);
                const sell = Number(item.sellingPrice || 0);

                totalQuantity += qty;
                totalValue += qty * purch;

                if (!docStatsMap.has(header.docNo)) {
                    docStatsMap.set(header.docNo, { itemCount: 0, totalQty: 0, totalVal: 0 });
                }
                const ds = docStatsMap.get(header.docNo);
                ds.itemCount += 1;
                ds.totalQty += qty;
                ds.totalVal += qty * purch;

                flatItems.push({
                    _id: item._id,
                    stockInHeaderId: header._id,
                    docNo: header.docNo,
                    docDate: header.date || header.createdAt,
                    receivedBy: header.createdBy?.userName || 'System',
                    supplierDocNo: item.supplierDocNo || header.supplierDocNo || '',
                    productId: prod?._id || item.productId,
                    name: prod?.name || '',
                    companyName: (prod?.companyName && prod.companyName !== '-') ? prod.companyName : (item.companyName || '-'),
                    unit: item.unit || prod?.unit || '-',
                    expiry: item.expiry || null,
                    quantity: qty,
                    purchasingPrice: purch,
                    sellingPrice: sell,
                    supplier: supp?._id || item.supplier || header.supplier?._id || header.supplier || '',
                    supplierName: supp?.name || '',
                    remarks: item.remarks || '',
                    createdAt: item.createdAt
                });
            });

            // Sort newest Doc # first, then line item creation order within doc
            flatItems.sort((a, b) => {
                if (b.docNo !== a.docNo) return b.docNo - a.docNo;
                return new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime();
            });

            const docsList = headers.map((h) => {
                const ds = docStatsMap.get(h.docNo) || { itemCount: 0, totalQty: 0, totalVal: 0 };
                return {
                    _id: h._id,
                    docNo: h.docNo,
                    date: h.date || h.createdAt,
                    supplier: h.supplier || null,
                    supplierDocNo: h.supplierDocNo || '',
                    createdBy: h.createdBy?.userName || 'System',
                    itemCount: ds.itemCount,
                    totalQty: ds.totalQty,
                    totalVal: ds.totalVal
                };
            });

            return res.status(200).json({
                msg: "success",
                result: {
                    items: flatItems,
                    docs: docsList,
                    summary: {
                        totalDocs: headers.length,
                        totalItems: flatItems.length,
                        totalQuantity,
                        totalValue
                    }
                }
            });
        } catch (err) {
            console.error("getAllStockInBulk error:", err);
            return res.status(500).json({ msg: "error", error: err.message });
        }
    },

    async bulkUpdateAll(req, res) {
        const executeUpdate = async (session) => {
            const { updates } = req.body || {};
            if (!Array.isArray(updates) || updates.length === 0) {
                throw new Error("updates must be a non-empty array");
            }

            const touchedProductIds = new Set();
            const headerCache = new Map();
            let processedCount = 0;

            const resolveHeaderForUpdate = async (update) => {
                if (update.stockInHeaderId && headerCache.has(String(update.stockInHeaderId))) {
                    return headerCache.get(String(update.stockInHeaderId));
                }
                if (update.docNo && headerCache.has(`doc:${update.docNo}`)) {
                    return headerCache.get(`doc:${update.docNo}`);
                }

                let header = null;
                if (update.stockInHeaderId) {
                    header = await StockInHeader.findById(update.stockInHeaderId).session(session);
                }
                if (!header && update.docNo) {
                    header = await StockInHeader.findOne({ docNo: Number(update.docNo) }).session(session);
                }
                if (!header) {
                    const parsedDocNo = (update.docNo && !Number.isNaN(Number(update.docNo)))
                        ? Number(update.docNo)
                        : await reserveNextStockInDocNo(session);
                    const arr = await StockInHeader.create(
                        [{
                            docNo: parsedDocNo,
                            supplier: update.supplier || null,
                            supplierDocNo: update.supplierDocNo || "",
                            date: update.docDate ? new Date(update.docDate) : new Date(),
                            createdBy: req.user?._id || null,
                            createdByRole: req.user?.role || "user"
                        }],
                        session ? { session } : {}
                    );
                    header = arr[0];
                    await Sequence.findOneAndUpdate(
                        { _id: "stockInDocument" },
                        { $max: { seq: parsedDocNo } },
                        { upsert: true, session }
                    );
                }

                headerCache.set(String(header._id), header);
                headerCache.set(`doc:${header.docNo}`, header);
                return header;
            };

            for (const rawUpdate of updates) {
                // Support both flat item updates and { documentId, itemId, fieldsToUpdate } shape
                const fields = rawUpdate.fieldsToUpdate || rawUpdate;
                const itemId = rawUpdate.itemId || rawUpdate._id;
                const isNew = !itemId || String(itemId).startsWith("new_");
                const isDeleted = Boolean(rawUpdate.isDeleted || fields.isDeleted);

                const productId = fields.productId || rawUpdate.productId;
                const quantity = fields.quantity !== undefined ? Number(fields.quantity) : undefined;
                const purchasingPrice = fields.purchasingPrice !== undefined
                    ? Number(fields.purchasingPrice)
                    : (fields.purchPrice !== undefined ? Number(fields.purchPrice) : undefined);
                const sellingPrice = fields.sellingPrice !== undefined ? Number(fields.sellingPrice) : undefined;
                const expiry = fields.expiry !== undefined ? fields.expiry : fields.expiryDate;
                const supplier = fields.supplier;
                const supplierDocNo = fields.supplierDocNo;
                const remarks = fields.remarks;

                if (!isDeleted) {
                    if (!productId) throw new Error("Product is required for all active rows");
                    if (quantity === undefined || Number.isNaN(quantity) || quantity <= 0) {
                        throw new Error("Quantity must be greater than 0");
                    }
                    if (purchasingPrice !== undefined && (Number.isNaN(purchasingPrice) || purchasingPrice < 0)) {
                        throw new Error("Purchasing price cannot be negative");
                    }
                    if (sellingPrice !== undefined && (Number.isNaN(sellingPrice) || sellingPrice < 0)) {
                        throw new Error("Selling price cannot be negative");
                    }
                    if (!expiry) throw new Error("Expiry date is required for all active rows");
                }

                if (isNew) {
                    if (isDeleted) continue;
                    const header = await resolveHeaderForUpdate(rawUpdate);
                    const prod = await Product.findById(productId).session(session);
                    if (!prod) throw new Error("Selected product not found");

                    const normalizedExp = normalizeExpiryDate(expiry);
                    const itemArr = await StockInItem.create(
                        [{
                            stockInHeaderId: header._id,
                            productId,
                            supplier: supplier || header.supplier || null,
                            supplierDocNo: supplierDocNo || header.supplierDocNo || "",
                            quantity,
                            purchasingPrice: purchasingPrice ?? 0,
                            sellingPrice: sellingPrice ?? 0,
                            expiry: normalizedExp,
                            unit: fields.unit || prod.unit || "",
                            remarks: remarks || ""
                        }],
                        session ? { session } : {}
                    );
                    const created = itemArr[0];

                    await updateStockBalanceAndTransaction({
                        productId,
                        quantityDelta: quantity,
                        unitCost: purchasingPrice ?? 0,
                        sellingPrice: sellingPrice ?? 0,
                        expiry: normalizedExp,
                        batchNumber: (fields.batchNumber || "").trim(),
                        transactionType: "STOCK_IN",
                        referenceType: "StockIn",
                        referenceId: created._id,
                        docNo: header.docNo,
                        createdBy: req.user?._id,
                        date: header.date || header.createdAt,
                        remarks: remarks || "Stock In added via bulk Excel view",
                        session
                    });

                    if (sellingPrice != null && sellingPrice > 0) {
                        await recordSellingPriceChangeIfModified({
                            productId,
                            newSellingPrice: sellingPrice,
                            source: "Stock In",
                            expiryDate: normalizedExp,
                            userObj: req.user,
                            session
                        });
                    }

                    touchedProductIds.add(String(productId));
                    processedCount++;
                } else {
                    const item = await StockInItem.findById(itemId).session(session);
                    if (!item) continue;

                    const header = await StockInHeader.findById(item.stockInHeaderId).session(session);
                    if (supplier !== undefined) item.supplier = supplier || null;
                    if (supplierDocNo !== undefined) item.supplierDocNo = supplierDocNo;
                    if (supplier !== undefined || supplierDocNo !== undefined) {
                        await item.save(session ? { session } : {});
                    }

                    if (isDeleted) {
                        if (item.expiry) {
                            const oldBal = await findMatchingStockBalance(item.productId, item.expiry, item.batchNumber, item.locationId, session);
                            if (oldBal) {
                                oldBal.quantity = Math.max(0, (oldBal.quantity || 0) - (item.quantity || 0));
                                await oldBal.save(session ? { session } : {});
                            }
                        }
                        await InventoryTransaction.deleteMany({ referenceId: item._id }, session ? { session } : {});
                        await StockInItem.findByIdAndDelete(item._id, session ? { session } : {});
                        touchedProductIds.add(String(item.productId));
                        processedCount++;
                    } else {
                        const prevSelling = Number(item.sellingPrice || 0);
                        const changedPids = await updateStockInItemHelper({
                            item,
                            productId: productId || item.productId,
                            quantity,
                            purchasingPrice,
                            sellingPrice,
                            expiry,
                            remarks,
                            docNo: header?.docNo || rawUpdate.docNo || 0,
                            reqUser: req.user,
                            session,
                            skipRecalc: true
                        });
                        changedPids.forEach((pid) => touchedProductIds.add(String(pid)));

                        if (sellingPrice != null && sellingPrice > 0 && sellingPrice !== prevSelling) {
                            await recordSellingPriceChangeIfModified({
                                productId: productId || item.productId,
                                newSellingPrice: sellingPrice,
                                source: "Stock In",
                                expiryDate: normalizeExpiryDate(expiry || item.expiry),
                                userObj: req.user,
                                session
                            });
                        }
                        processedCount++;
                    }
                }
            }

            for (const pId of touchedProductIds) {
                await recalculateRunningBalances(pId, session);
            }

            return { count: processedCount, touchedProducts: touchedProductIds.size };
        };

        try {
            const session = await mongoose.startSession();
            let useTransaction = true;
            try {
                session.startTransaction();
            } catch (e) {
                useTransaction = false;
                session.endSession();
            }

            if (useTransaction) {
                try {
                    const out = await executeUpdate(session);
                    await session.commitTransaction();
                    session.endSession();
                    return res.status(200).json({ msg: "success", count: out.count, result: "Bulk update completed" });
                } catch (txError) {
                    await session.abortTransaction();
                    session.endSession();

                    const errorMsg = txError.message || '';
                    const isTxUnsupported = errorMsg.includes('replica set') ||
                        errorMsg.includes('Transaction numbers') ||
                        errorMsg.includes('does not support') ||
                        txError.code === 20 ||
                        txError.codeName === 'IllegalOperation';

                    if (isTxUnsupported) {
                        console.warn('⚠️ MongoDB transaction unsupported. Retrying without transaction.');
                        const out = await executeUpdate(null);
                        return res.status(200).json({ msg: "success", count: out.count, result: "Bulk update completed" });
                    } else {
                        throw txError;
                    }
                }
            } else {
                const out = await executeUpdate(null);
                return res.status(200).json({ msg: "success", count: out.count, result: "Bulk update completed" });
            }
        } catch (err) {
            console.error("Bulk update all stock in error:", err);
            return res.status(500).json({ msg: "error", result: err.message, error: err.message });
        }
    },

    async bulkUpdate(req, res) {
        const executeUpdate = async (session) => {
            const { updates, docNo } = req.body || {};
            if (!Array.isArray(updates)) {
                throw new Error("updates must be an array");
            }

            const parsedDocNo = Number(docNo || updates[0]?.docNo || 1);
            let header = await StockInHeader.findOne({ docNo: parsedDocNo }).session(session);
            if (!header) {
                const headerArr = await StockInHeader.create(
                    [{
                        docNo: parsedDocNo,
                        date: new Date(),
                        createdBy: req.user?._id || null
                    }],
                    session ? { session } : {}
                );
                header = headerArr[0];
                await Sequence.findOneAndUpdate(
                    { _id: "stockInDocument" },
                    { $max: { seq: parsedDocNo } },
                    { upsert: true, session }
                );
            }

            for (const update of updates) {
                const { _id, productId, quantity, purchasingPrice, sellingPrice, expiry, remarks, supplier, supplierDocNo, isDeleted } = update;
                if (!_id || String(_id).startsWith("new_")) {
                    if (isDeleted) continue;
                    const itemArr = await StockInItem.create(
                        [{
                            stockInHeaderId: header._id,
                            productId,
                            supplier: supplier || header.supplier,
                            supplierDocNo: supplierDocNo || header.supplierDocNo || "",
                            quantity: Number(quantity || 0),
                            purchasingPrice: Number(purchasingPrice || 0),
                            sellingPrice: Number(sellingPrice || 0),
                            expiry: expiry ? new Date(expiry) : null,
                            remarks: remarks || ""
                        }],
                        session ? { session } : {}
                    );
                    const item = itemArr[0];

                    await updateStockBalanceAndTransaction({
                        productId,
                        quantityDelta: Number(quantity || 0),
                        unitCost: Number(purchasingPrice || 0),
                        sellingPrice: Number(sellingPrice || 0),
                        expiry: normalizeExpiryDate(expiry),
                        batchNumber: (update.batchNumber || "").trim(),
                        transactionType: "STOCK_IN",
                        referenceType: "StockIn",
                        referenceId: item._id,
                        docNo: parsedDocNo,
                        createdBy: req.user?._id,
                        remarks: remarks || "Stock In added via bulk update",
                        session
                    });

                    if (sellingPrice != null && Number(sellingPrice) > 0) {
                        await recordSellingPriceChangeIfModified({
                            productId,
                            newSellingPrice: Number(sellingPrice),
                            source: "Stock In",
                            expiryDate: normalizeExpiryDate(expiry),
                            userObj: req.user,
                            session
                        });
                    }
                } else {
                    const item = await StockInItem.findById(_id).session(session);
                    if (!item) continue;

                    if (supplier) item.supplier = supplier;
                    if (supplierDocNo) item.supplierDocNo = supplierDocNo;

                    if (isDeleted) {
                        if (item.expiry) {
                            let oldBal = await findMatchingStockBalance(item.productId, item.expiry, item.batchNumber, item.locationId, session);
                            if (oldBal) {
                                oldBal.quantity = Math.max(0, (oldBal.quantity || 0) - (item.quantity || 0));
                                await oldBal.save(session ? { session } : {});
                            }
                        }

                        await InventoryTransaction.deleteMany(
                            { referenceId: item._id },
                            session ? { session } : {}
                        );

                        await StockInItem.findByIdAndDelete(_id, session ? { session } : {});
                        await recalculateRunningBalances(item.productId, session);
                    } else {
                        await updateStockInItemHelper({
                            item,
                            productId: productId || update.product?._id || update.product,
                            quantity,
                            purchasingPrice,
                            sellingPrice,
                            expiry,
                            remarks,
                            docNo: parsedDocNo,
                            reqUser: req.user,
                            session
                        });
                    }
                }
            }

            return "Bulk update completed";
        };

        try {
            const session = await mongoose.startSession();
            let useTransaction = true;
            try {
                session.startTransaction();
            } catch (e) {
                useTransaction = false;
                session.endSession();
            }

            if (useTransaction) {
                try {
                    const resMsg = await executeUpdate(session);
                    await session.commitTransaction();
                    session.endSession();
                    return res.status(200).json({ msg: "success", result: resMsg });
                } catch (txError) {
                    await session.abortTransaction();
                    session.endSession();

                    const errorMsg = txError.message || '';
                    const isTxUnsupported = errorMsg.includes('replica set') ||
                        errorMsg.includes('Transaction numbers') ||
                        errorMsg.includes('does not support') ||
                        txError.code === 20 ||
                        txError.codeName === 'IllegalOperation';

                    if (isTxUnsupported) {
                        console.warn('⚠️ MongoDB transaction unsupported. Retrying without transaction.');
                        const resMsg = await executeUpdate(null);
                        return res.status(200).json({ msg: "success", result: resMsg });
                    } else {
                        throw txError;
                    }
                }
            } else {
                const resMsg = await executeUpdate(null);
                return res.status(200).json({ msg: "success", result: resMsg });
            }
        } catch (err) {
            console.error("Bulk update stock in error:", err);
            return res.status(500).json({ msg: "error", error: err.message });
        }
    },

    async stockInUpdateQuantity(req, res) {
        try {
            const { id } = req.params;
            const { quantity, purchasingPrice, sellingPrice, expiry, remarks, supplier, supplierDocNo } = req.body || {};
            const item = await StockInItem.findById(id);
            if (!item) return res.status(404).json({ msg: "not found" });

            if (supplier) {
                item.supplier = supplier;
                await StockInHeader.findByIdAndUpdate(item.stockInHeaderId, { supplier });
            }
            if (supplierDocNo) {
                item.supplierDocNo = supplierDocNo;
            }
            await item.save();

            await updateStockInItemHelper({
                item,
                quantity: quantity !== undefined ? Number(quantity) : undefined,
                purchasingPrice: purchasingPrice !== undefined ? Number(purchasingPrice) : undefined,
                sellingPrice: sellingPrice !== undefined ? Number(sellingPrice) : undefined,
                expiry: expiry ? new Date(expiry) : undefined,
                remarks,
                docNo: 0,
                reqUser: req.user,
                session: null
            });

            if (sellingPrice !== undefined && Number(sellingPrice) > 0) {
                await recordSellingPriceChangeIfModified({
                    productId: item.productId,
                    newSellingPrice: Number(sellingPrice),
                    source: "Stock In",
                    expiryDate: expiry ? new Date(expiry) : item.expiry,
                    userObj: req.user
                });
            }

            return res.status(200).json({ msg: "success", result: item });
        } catch (err) {
            console.error("stockInUpdateQuantity error:", err);
            return res.status(500).json({ msg: "error", error: err.message });
        }
    },

    async deleteStockIn(req, res) {
        try {
            const { id, docNo } = req.body || req.params;
            if (id) {
                const item = await StockInItem.findById(id);
                if (item) {
                    if (item.expiry) {
                        let oldBal = await findMatchingStockBalance(item.productId, item.expiry, item.batchNumber, item.locationId);
                        if (oldBal) {
                            oldBal.quantity = Math.max(0, (oldBal.quantity || 0) - (item.quantity || 0));
                            await oldBal.save();
                        }
                    }
                    await InventoryTransaction.deleteMany({ referenceId: item._id });
                    await StockInItem.findByIdAndDelete(id);
                    await recalculateRunningBalances(item.productId);
                }
            } else if (docNo) {
                const header = await StockInHeader.findOne({ docNo: Number(docNo) });
                if (header) {
                    const items = await StockInItem.find({ stockInHeaderId: header._id });
                    for (const item of items) {
                        if (item.expiry) {
                            let oldBal = await findMatchingStockBalance(item.productId, item.expiry, item.batchNumber, item.locationId);
                            if (oldBal) {
                                oldBal.quantity = Math.max(0, (oldBal.quantity || 0) - (item.quantity || 0));
                                await oldBal.save();
                            }
                        }
                        await InventoryTransaction.deleteMany({ referenceId: item._id });
                        await recalculateRunningBalances(item.productId);
                    }
                    await StockInItem.deleteMany({ stockInHeaderId: header._id });
                    await StockInHeader.findByIdAndDelete(header._id);
                }
            }

            return res.status(200).json({ msg: "success", result: "Deleted" });
        } catch (err) {
            return res.status(500).json({ msg: "error", error: err.message });
        }
    },

    async updateStockIn(req, res) {
        return res.status(200).json({ msg: "success" });
    }
};

module.exports = stockInController;
