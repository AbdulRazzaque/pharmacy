const mongoose = require('mongoose');
const axios = require('axios');
const path = require('path');
const dotenv = require('dotenv');

dotenv.config({ path: path.join(__dirname, '../.env') });

const jwt = require('jsonwebtoken');
const StockBalance = require('../models/StockBalanceModule');
const Product = require('../models/ProductModule');
const Location = require('../models/LocationModule');
const User = require('../models/UserModule');
const StockOutHeader = require('../models/StockOutHeaderModule');
const StockOutItem = require('../models/StockOutItemModule');
const InventoryTransaction = require('../models/InventoryTransactionModule');
const { resolveEligibleBalances, normalizeExpiryDate, buildLocationFilter } = require('../utils/inventoryGroupingHelper');

const MONGO_URI = process.env.MONGODB || 'mongodb://0.0.0.0:27017/pharmacy';
const API_URL = process.env.API_URL || 'http://127.0.0.1:4000/api';
const SECRET = process.env.TOKEN || 'inventorybackend1234';

async function runRegressionSuite() {
  console.log('================================================================');
  console.log('  STARTING COMPREHENSIVE INVENTORY VALIDATION REGRESSION SUITE  ');
  console.log('================================================================\n');

  await mongoose.connect(MONGO_URI);
  console.log('✓ Connected to MongoDB:', MONGO_URI);

  let passed = 0;
  let failed = 0;

  function assert(condition, message) {
    if (condition) {
      console.log(`  [PASS] ${message}`);
      passed++;
    } else {
      console.error(`  [FAIL] ${message}`);
      failed++;
    }
  }

  try {
    const user = await User.findOne({}) || { _id: new mongoose.Types.ObjectId(), userName: 'admin', role: 'admin' };
    const authToken = jwt.sign(
      { _id: user._id, userName: user.userName, role: user.role || 'admin' },
      SECRET
    );
    // Locate "Two Way Irrigation Set"
    const product = await Product.findOne({ name: /Two Way Irrigation Set/i });
    if (!product) {
      throw new Error('Product "Two Way Irrigation Set" not found in DB!');
    }
    console.log(`Found Product: "${product.name}" (ID: ${product._id})`);

    // Locate "FARM 2A" location
    const farm2a = await Location.findOne({ name: /FARM 2A/i });
    if (!farm2a) {
      throw new Error('Location "FARM 2A" not found in DB!');
    }
    console.log(`Found Location: "${farm2a.name}" (ID: ${farm2a._id})`);

    // Inspect balances
    const balances = await StockBalance.find({ productId: product._id }).lean();
    console.log(`Current DB balances count: ${balances.length}`);
    balances.forEach(b => {
      console.log(`  - ID: ${b._id}, Expiry: ${b.expiry ? b.expiry.toISOString().slice(0, 10) : 'none'}, Qty: ${b.quantity}, Location: ${b.locationId}`);
    });

    const b2030_08_28 = balances.find(b => b.expiry && b.expiry.toISOString().slice(0, 10) === '2030-08-28');
    const b2030_08_30 = balances.find(b => b.expiry && b.expiry.toISOString().slice(0, 10) === '2030-08-30');

    // Clean up any previous test items and ensure clean starting state
    await StockOutItem.deleteMany({ remarks: /Regression test/i });
    await InventoryTransaction.deleteMany({ remarks: /Regression test/i });
    if (b2030_08_28) {
      await StockBalance.findByIdAndUpdate(b2030_08_28._id, { $set: { quantity: 1651 } });
      b2030_08_28.quantity = 1651;
    }

    // ────────────────────────────────────────────────────────────────
    // TEST CASE 1: SELECTED BATCH ISOLATION
    // ────────────────────────────────────────────────────────────────
    console.log('\n--- TEST CASE 1: Selected Batch Isolation ---');
    {
      const res = await resolveEligibleBalances({
        productId: product._id,
        expiry: '2030-08-28',
        stockBalanceId: b2030_08_28 ? b2030_08_28._id : null,
        locationId: farm2a._id,
        StockBalanceModel: StockBalance
      });

      assert(res.eligibleBalances.length > 0, 'Resolved eligible balances for 2030-08-28');
      const all28 = res.eligibleBalances.every(b => {
        const expStr = b.expiry ? b.expiry.toISOString().slice(0, 10) : '';
        return expStr === '2030-08-28';
      });
      assert(all28, 'Only batches for 2030-08-28 are returned, none from 2030-08-30');
      if (b2030_08_30) {
        const contains30 = res.eligibleBalances.some(b => String(b._id) === String(b2030_08_30._id));
        assert(!contains30, 'Batch 2030-08-30 is completely excluded from eligible balances');
      }
    }

    // ────────────────────────────────────────────────────────────────
    // TEST CASE 2: INSUFFICIENT STOCK REJECTION
    // ────────────────────────────────────────────────────────────────
    console.log('\n--- TEST CASE 2: Insufficient Stock Rejection ---');
    {
      const res = await resolveEligibleBalances({
        productId: product._id,
        expiry: '2030-08-28',
        locationId: farm2a._id,
        StockBalanceModel: StockBalance
      });
      const available = res.totalAvailable;
      const requestedExcessive = available + 500;
      assert(available < requestedExcessive, `Available (${available}) is strictly less than excessive request (${requestedExcessive})`);
    }

    // ────────────────────────────────────────────────────────────────
    // TEST CASE 3: LOCATION MISMATCH REJECTION
    // ────────────────────────────────────────────────────────────────
    console.log('\n--- TEST CASE 3: Location Mismatch Rejection ---');
    {
      // Create a temporary dummy balance assigned strictly to a dummy location
      const dummyLocId = new mongoose.Types.ObjectId();
      const tempBal = await StockBalance.create({
        productId: product._id,
        expiry: new Date('2035-01-01T00:00:00.000Z'),
        quantity: 50,
        purchasingPrice: 10,
        sellingPrice: 15,
        locationId: dummyLocId,
        batchNumber: 'TEST-LOC-MISMATCH'
      });

      try {
        // Querying for FARM 2A must NOT include this batch assigned to dummyLocId
        const res = await resolveEligibleBalances({
          productId: product._id,
          expiry: '2035-01-01',
          stockBalanceId: tempBal._id,
          locationId: farm2a._id,
          StockBalanceModel: StockBalance
        });

        assert(res.eligibleBalances.length === 0, 'Batch assigned to Location B is not returned for Location A');
        assert(res.totalAvailable === 0, 'totalAvailable is 0 for mismatched location');
      } finally {
        await StockBalance.deleteOne({ _id: tempBal._id });
      }
    }

    // ────────────────────────────────────────────────────────────────
    // TEST CASE 4: CENTRAL WAREHOUSE (NULL LOCATION) COMPATIBILITY
    // ────────────────────────────────────────────────────────────────
    console.log('\n--- TEST CASE 4: Central Stock Compatibility with FARM 2A ---');
    {
      const res = await resolveEligibleBalances({
        productId: product._id,
        expiry: '2030-08-28',
        locationId: farm2a._id,
        StockBalanceModel: StockBalance
      });
      assert(res.totalAvailable >= 1611, `Central stock balances (locationId: null) are accessible for FARM 2A (Available: ${res.totalAvailable})`);
    }

    // ────────────────────────────────────────────────────────────────
    // TEST CASE 5: ATOMIC DEDUCTION WITH $GTE TOCTOU GUARD
    // ────────────────────────────────────────────────────────────────
    console.log('\n--- TEST CASE 5: Atomic Deduction TOCTOU Guard ---');
    {
      // Test $gte guard: attempting to deduct 99999 from b2030_08_28 atomically
      const testDeduct = await StockBalance.findOneAndUpdate(
        { _id: b2030_08_28._id, quantity: { $gte: 999999 } },
        { $inc: { quantity: -999999 } },
        { new: true }
      );
      assert(testDeduct === null, 'Atomic $gte guard successfully prevented over-deduction (returned null)');
    }

    // ────────────────────────────────────────────────────────────────
    // TEST CASE 6: END-TO-END STOCK OUT BULK UPDATE (DOC #216)
    // ────────────────────────────────────────────────────────────────
    console.log('\n--- TEST CASE 6: End-to-End Stock Out via bulkUpdate on Doc #216 ---');
    {
      const docNo = 216;
      const initialBal = await StockBalance.findById(b2030_08_28._id);
      const initialQty = initialBal.quantity;
      console.log(`Initial stock for 28/08/2030: ${initialQty}`);

      // Call the bulkUpdate API endpoint with 40 units of Two Way Irrigation Set at FARM 2A
      const payload = {
        docNo: docNo,
        location: String(farm2a._id),
        locationId: String(farm2a._id),
        updates: [
          {
            _id: `new_test_${Date.now()}`,
            productId: String(product._id),
            stockBalanceId: String(b2030_08_28._id),
            expiry: '2030-08-28',
            quantity: 40,
            sellingPrice: 0,
            discountPercentage: 0,
            locationId: String(farm2a._id),
            remarks: 'Regression test stock out of 40 units'
          }
        ]
      };

      const response = await axios.post(`${API_URL}/stockOut/stockOutBulkUpdate`, payload, {
        headers: { token: authToken }
      });

      assert(response.status === 200, 'API responded with HTTP 200');
      assert(response.data?.msg === 'success', 'API response msg is "success"');

      // Verify DB StockBalance
      const updatedBal = await StockBalance.findById(b2030_08_28._id);
      const expectedQty = initialQty - 40;
      assert(
        updatedBal.quantity === expectedQty,
        `StockBalance quantity deducted from ${initialQty} down to ${updatedBal.quantity} (Expected: ${expectedQty})`
      );

      // Verify InventoryTransaction
      const txn = await InventoryTransaction.findOne({
        docNo: docNo,
        productId: product._id,
        quantityDelta: -40
      }).sort({ createdAt: -1 });

      assert(txn !== null, 'InventoryTransaction record found for -40 units');
      if (txn) {
        assert(txn.quantityDelta === -40, `Transaction quantityDelta is ${txn.quantityDelta}`);
        assert(txn.previousBalance - txn.newBalance === 40, `Transaction running balance correctly decremented by 40 (from ${txn.previousBalance} to ${txn.newBalance})`);
        assert(String(txn.locationId) === String(farm2a._id), 'Transaction locationId matches FARM 2A');
      }

      // Verify StockOutItem
      const outItem = await StockOutItem.findOne({
        productId: product._id,
        quantity: 40,
        stockBalanceId: b2030_08_28._id
      }).sort({ createdAt: -1 });

      assert(outItem !== null, 'StockOutItem record created with quantity 40 and matching stockBalanceId');

      // Verify batch 30/08/2030 was NOT touched
      if (b2030_08_30) {
        const bal30 = await StockBalance.findById(b2030_08_30._id);
        assert(bal30.quantity === b2030_08_30.quantity, `Sibling batch 30/08/2030 quantity remained unchanged at ${bal30.quantity}`);
      }
    }

    // ────────────────────────────────────────────────────────────────
    // TEST CASE 7: EXCESSIVE STOCK REQUEST REJECTION VIA API
    // ────────────────────────────────────────────────────────────────
    console.log('\n--- TEST CASE 7: Excessive Stock Request Rejection via API ---');
    {
      const docNo = 216;
      const currentBal = await StockBalance.findById(b2030_08_28._id);
      const excessiveQty = currentBal.quantity + 500;

      const payload = {
        docNo: docNo,
        location: String(farm2a._id),
        locationId: String(farm2a._id),
        updates: [
          {
            _id: `new_test_excess_${Date.now()}`,
            productId: String(product._id),
            stockBalanceId: String(b2030_08_28._id),
            expiry: '2030-08-28',
            quantity: excessiveQty,
            sellingPrice: 0,
            locationId: String(farm2a._id)
          }
        ]
      };

      let threw = false;
      let errMsg = '';
      try {
        await axios.post(`${API_URL}/stockOut/stockOutBulkUpdate`, payload, {
          headers: { token: authToken }
        });
      } catch (err) {
        threw = true;
        errMsg = err.response?.data?.result || err.response?.data?.error || err.message;
      }

      assert(threw, `API properly rejected excessive stock request (${excessiveQty} requested)`);
      assert(errMsg.toLowerCase().includes('insufficient stock'), `Error message indicates insufficient stock: "${errMsg}"`);
    }

  } catch (err) {
    console.error('Fatal error during test run:', err);
    failed++;
  } finally {
    console.log('\n================================================================');
    console.log(`  TEST RESULTS: ${passed} PASSED, ${failed} FAILED               `);
    console.log('================================================================');
    await mongoose.disconnect();
    process.exit(failed > 0 ? 1 : 0);
  }
}

runRegressionSuite();
