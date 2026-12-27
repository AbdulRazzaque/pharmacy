import React, { useState, useEffect, useMemo, useCallback } from 'react';
import axios from 'axios';
import { useParams, useNavigate } from 'react-router-dom';
import { Card, CardContent } from '../../components/ui/card';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Alert, AlertDescription } from '../../components/ui/alert';
import { ArrowLeft, Save, Trash2, ShieldAlert, RefreshCw, FileText, Search, Printer, Plus, Calendar } from 'lucide-react';
import StockOutProductDropdownCell from '../../components/ui/StockOutProductDropdownCell';
import moment from 'moment';
import { getToken, getUserInfo } from '../../utils/auth';
import { PageHeader } from '../../components/ui/page-header';
import { Badge } from '../../components/ui/badge';

const StockOutDocExcelEdit = () => {
  const { docNo } = useParams();
  const navigate = useNavigate();
  const [items, setItems] = useState([]);
  const [originalItems, setOriginalItems] = useState([]);
  const [locations, setLocations] = useState([]);
  // stocks: live inventory data from getAllStocks, grouped per product+expiry batch
  // (same data source as the Stock Out entry page)
  const [stocks, setStocks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [alert, setAlert] = useState({ show: false, message: '', type: '' });

  // Document-level meta for PDF print and Date editing
  const [docDate, setDocDate] = useState(new Date());
  const [docDateChanged, setDocDateChanged] = useState(false);
  const [docLocationId, setDocLocationId] = useState('');
  const [docLocationName, setDocLocationName] = useState('');
  const [originalDocLocationId, setOriginalDocLocationId] = useState('');
  const [docLocationChanged, setDocLocationChanged] = useState(false);
  const [trainerName, setTrainerName] = useState('');
  const [storeIncharge, setStoreIncharge] = useState('');
  const [takenBy, setTakenBy] = useState('');
  const [veterinarian, setVeterinarian] = useState('');
  const [comments, setComments] = useState('');

  // Autocomplete state is managed inside StockOutProductDropdownCell

  // Row Delete Modal state
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [rowIdxToDelete, setRowIdxToDelete] = useState(null);

  // Grid/Sheet states
  const [dirtyRows, setDirtyRows] = useState({});
  const [validationErrors, setValidationErrors] = useState({});

  // Navigation guard state
  const [nextPath, setNextPath] = useState(null);
  const [showBlockerModal, setShowBlockerModal] = useState(false);

  // Search/Filters states
  const [searchQuery, setSearchQuery] = useState('');

  // Pagination
  const [page, setPage] = useState(1);
  const pageSize = 50;

  const isAdmin = useMemo(() => ['admin', 'superadmin'].includes((getUserInfo()?.role || '').toLowerCase()), []);
  const token = getToken();

  // Columns definition based on permissions
  const columns = useMemo(() => {
    return ['productId', 'quantity', 'sellingPrice', 'discountPercentage', 'locationId', 'expiry'];
  }, []);

  const hasUnsavedChanges = useMemo(() => {
    return Object.keys(dirtyRows).length > 0 || docDateChanged || docLocationChanged;
  }, [dirtyRows, docDateChanged, docLocationChanged]);

  // Intercept browser reload / tab close
  useEffect(() => {
    const handleBeforeUnload = (e) => {
      if (hasUnsavedChanges) {
        e.preventDefault();
        e.returnValue = 'You have unsaved changes. Do you want to save before leaving?';
        return e.returnValue;
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [hasUnsavedChanges]);

  // Intercept internal routing transitions
  useEffect(() => {
    const handleAnchorClick = (e) => {
      if (!hasUnsavedChanges) return;

      const target = e.target.closest('a');
      if (target) {
        const href = target.getAttribute('href');
        if (href && !href.startsWith('#')) {
          e.preventDefault();
          e.stopPropagation();
          setNextPath(href);
          setShowBlockerModal(true);
        }
      }
    };

    document.addEventListener('click', handleAnchorClick, true);
    return () => document.removeEventListener('click', handleAnchorClick, true);
  }, [hasUnsavedChanges]);

  useEffect(() => {
    fetchData();
  }, [docNo]);

  const fetchData = async () => {
    const stockMap = new Map();
    try {
      setLoading(true);
      // Fetch document details
      const docRes = await axios.post(
        `${process.env.REACT_APP_DEVELOPMENT}/api/stockOut/getStockOutByDocNo`,
        { docNo },
        { headers: { token } }
      );

      // Fetch locations list
      const locationRes = await axios.get(
        `${process.env.REACT_APP_DEVELOPMENT}/api/location/getAllLocations`,
        { headers: { token } }
      );

      if (locationRes.data?.msg === 'success') {
        setLocations(locationRes.data.result || []);
      }

      // Fetch live inventory stocks (same as Stock Out page)
      try {
        const stockRes = await axios.get(
          `${process.env.REACT_APP_DEVELOPMENT}/api/stock/getAllStocks`,
          { headers: { token } }
        );
        (stockRes.data.result || []).forEach(stock => {
          if (stock.expiryArray && stock.expiryArray.length > 0) {
            stock.expiryArray.forEach(expiryItem => {
              const productId = String(stock.product?._id || stock.product || stock._id);
              const productName = stock.name || stock.product?.name || 'Unknown';
              const expiryDate = expiryItem.expiry ? moment(expiryItem.expiry).format('YYYY-MM-DD') : 'no-expiry';
              const stockBalId = expiryItem.stockBalanceId || expiryItem.primaryStockBalanceId || expiryItem._id;
              const mapKey = expiryItem.groupId || (stockBalId ? String(stockBalId) : `${productId}_${expiryDate}_${expiryItem.batchNumber || ''}`);

              const productPrice = Number(stock.product?.sellingPrice ?? stock.sellingPrice ?? 0);
              const effectivePrice = productPrice > 0 ? productPrice : (expiryItem.sellingPrice ?? 0);
              stockMap.set(mapKey, {
                _id: mapKey,
                stockBalanceId: stockBalId,
                stockBalanceIds: expiryItem.stockBalanceIds || (stockBalId ? [stockBalId] : []),
                groupId: expiryItem.groupId || mapKey,
                locationId: expiryItem.locationId || null,
                batchNumber: expiryItem.batchNumber || '',
                originalStockId: stock._id,
                productName,
                companyName: stock.product?.companyName || '',
                type: stock.product?.type || '',
                unit: stock.product?.unit || '',
                quantity: expiryItem.quantity || 0,
                purchasingPrice: expiryItem.purchasingPrice ?? 0,
                sellingPrice: effectivePrice,
                productId: productId,
                expiry: expiryItem.expiry || null,
              });
            });
          }
        });
        setStocks(Array.from(stockMap.values()));
      } catch (err) {
        console.error('Error fetching stocks:', err);
      }

      // Fetch latest PDF record metadata
      let pdfLocationId = '';
      let pdfLocationName = '';
      try {
        const pdfRes = await axios.get(
          `${process.env.REACT_APP_DEVELOPMENT}/api/stockOutPdf/byDocNo/${docNo}`,
          { headers: { token } }
        );
        if (pdfRes.data?.success && pdfRes.data.data) {
          const p = pdfRes.data.data;
          setDocDate(p.date);
          pdfLocationId = p.locationId ? String(p.locationId) : '';
          pdfLocationName = p.locationName || '';
          setDocLocationId(pdfLocationId);
          setDocLocationName(pdfLocationName);
          setTrainerName(p.trainerName || '');
          setStoreIncharge(p.storeIncharge || '');
          setTakenBy(p.takenBy || '');
          setVeterinarian(p.veterinarian || '');
          setComments(p.comments || '');
        }
      } catch (err) {
        console.error("Error fetching PDF metadata:", err);
      }

      if (docRes.data?.msg === 'success' && docRes.data.result?.[0]) {
        const docHeader = docRes.data.result[0];
        const fetchedDate = docHeader.date || docHeader.createdAt;
        if (fetchedDate) {
          setDocDate(fetchedDate);
          setDocDateChanged(false);
        }

        const rawItems = docHeader.doc || [];
        const headerLocId = docHeader.locationId || docHeader.location?._id || (typeof docHeader.location === 'string' ? docHeader.location : '');
        const firstItemLoc = rawItems[0]?.locationId || rawItems[0]?.location?._id || (typeof rawItems[0]?.location === 'string' ? rawItems[0].location : '');
        const finalInitialLocId = String(headerLocId || firstItemLoc || pdfLocationId || '');
        const finalInitialLocName = docHeader.locationName || docHeader.location?.name || rawItems[0]?.locationName || rawItems[0]?.location?.name || pdfLocationName || '';

        if (finalInitialLocId) {
          setDocLocationId(finalInitialLocId);
          setOriginalDocLocationId(finalInitialLocId);
          setDocLocationName(finalInitialLocName);
        }
        if (rawItems[0]?.trainerName) {
          setTrainerName(prev => prev || rawItems[0].trainerName);
        }
        if (rawItems[0]?.doctorName) {
          setVeterinarian(prev => prev || rawItems[0].doctorName);
        }

        setDocLocationChanged(false);
        setDirtyRows({});

        // Map to format editable state and look up current available quantity
        const mapped = rawItems.map(item => {
          const itemPId = String(item.productId?._id || item.product?._id || item.productId || item.product || '');
          const itemExpiry = item.expiry ? moment(item.expiry).format('YYYY-MM-DD') : '';

          const matchingStock = (stockMap ? Array.from(stockMap.values()) : []).find(s => {
            const stockPId = String(s.productId?._id || s.productId || '');
            const stockExpiry = s.expiry ? moment(s.expiry).format('YYYY-MM-DD') : '';
            return stockPId === itemPId && ((!stockExpiry && !itemExpiry) || (stockExpiry === itemExpiry));
          });

          // Include current item quantity since it is already deducted in stock count
          const currentItemQty = Math.abs(item.quantity || 0);
          const remainingStockQty = matchingStock ? Number(matchingStock.quantity || 0) : 0;
          const availableQty = remainingStockQty + currentItemQty;

          const resolvedCompanyName = (item.companyName && item.companyName !== '-')
            ? item.companyName
            : (item.productId?.companyName || item.product?.companyName || matchingStock?.companyName || '-');

          const rowLocId = String(item.locationId || finalInitialLocId || '');

          return {
            _id: item._id,
            name: item.name || item.productId?.name || item.product?.name || '',
            companyName: resolvedCompanyName,
            unit: item.unit || item.productId?.unit || item.product?.unit || '-',
            productId: itemPId,
            stockBalanceId: item.stockBalanceId?._id || item.stockBalanceId || matchingStock?.stockBalanceId || null,
            stockBalanceIds: item.stockBalanceIds || matchingStock?.stockBalanceIds || [],
            batchNumber: item.batchNumber || matchingStock?.batchNumber || '',
            groupId: item.groupId || matchingStock?.groupId || null,
            expiry: itemExpiry,
            quantity: currentItemQty,
            sellingPrice: item.sellingPrice || 0,
            discountPercentage: item.discountPercentage || 0,
            locationId: rowLocId,
            availableQty: availableQty,
            createdAt: item.createdAt,
            isDeleted: false
          };
        });
        setItems(mapped);
        setOriginalItems(JSON.parse(JSON.stringify(mapped)));
      } else {
        showAlert('Failed to retrieve document details.', 'error');
      }
    } catch (err) {
      console.error(err);
      showAlert('Error fetching data from API.', 'error');
    } finally {
      setLoading(false);
    }
  };

  // Helper to re-evaluate available stock and applicable price for a given product, expiry and location
  const getStockAndPriceForContext = useCallback((productId, expiry, locationId, originalRowQty = 0) => {
    if (!productId) return { availableQty: 0, applicablePrice: null };
    const pId = String(productId);
    const normExpiry = expiry ? moment(expiry).format('YYYY-MM-DD') : '';

    const matchingStock = stocks.find(s => {
      const sPId = String(s.productId?._id || s.productId || '');
      const sExpiry = s.expiry ? moment(s.expiry).format('YYYY-MM-DD') : '';
      const expiryMatch = (!sExpiry && !normExpiry) || (sExpiry === normExpiry);
      const locMatch = locationId && s.locationId && String(s.locationId) === String(locationId);
      return sPId === pId && expiryMatch && locMatch;
    }) || stocks.find(s => {
      const sPId = String(s.productId?._id || s.productId || '');
      const sExpiry = s.expiry ? moment(s.expiry).format('YYYY-MM-DD') : '';
      const expiryMatch = (!sExpiry && !normExpiry) || (sExpiry === normExpiry);
      const isCentral = !s.locationId;
      return sPId === pId && expiryMatch && isCentral;
    }) || stocks.find(s => {
      const sPId = String(s.productId?._id || s.productId || '');
      const sExpiry = s.expiry ? moment(s.expiry).format('YYYY-MM-DD') : '';
      return sPId === pId && ((!sExpiry && !normExpiry) || (sExpiry === normExpiry));
    });

    const remainingStockQty = matchingStock ? Number(matchingStock.quantity || 0) : 0;
    const availableQty = remainingStockQty + Number(originalRowQty || 0);

    const applicablePrice = (matchingStock && matchingStock.sellingPrice !== undefined && matchingStock.sellingPrice !== null)
      ? Number(matchingStock.sellingPrice)
      : null;

    return { availableQty, applicablePrice };
  }, [stocks]);

  // Handle Document Header Location change
  const handleHeaderLocationChange = (newLocId) => {
    const selLoc = locations.find(l => String(l._id) === String(newLocId));
    setDocLocationId(newLocId);
    if (selLoc) {
      setDocLocationName(selLoc.name);
      if (selLoc.trainerName) setTrainerName(selLoc.trainerName);
      if (selLoc.doctorName) setVeterinarian(selLoc.doctorName);
    } else {
      setDocLocationName('');
    }

    const isHeaderLocChanged = String(newLocId) !== String(originalDocLocationId);
    setDocLocationChanged(isHeaderLocChanged);

    // Cascade location change to all active items
    const updated = items.map(item => {
      if (item.isDeleted) return item;
      const original = originalItems.find(orig => orig._id === item._id);
      const origQty = original ? Number(original.quantity || 0) : 0;
      const { availableQty, applicablePrice } = getStockAndPriceForContext(item.productId, item.expiry, newLocId, origQty);

      const nextItem = {
        ...item,
        locationId: newLocId,
        availableQty: availableQty
      };

      if (applicablePrice !== null && applicablePrice > 0 && (!item.sellingPrice || item.sellingPrice === original?.sellingPrice)) {
        nextItem.sellingPrice = applicablePrice;
      }

      return nextItem;
    });

    setItems(updated);

    // Update dirtyRows
    setDirtyRows(prev => {
      const next = { ...prev };
      updated.forEach(item => {
        const original = originalItems.find(orig => orig._id === item._id);
        let rowChanged = false;
        if (!original || item.isDeleted) {
          rowChanged = true;
        } else {
          for (const col of columns) {
            if (String(item[col] ?? '') !== String(original[col] ?? '')) {
              rowChanged = true;
              break;
            }
          }
        }
        if (rowChanged) {
          next[item._id] = true;
        } else {
          delete next[item._id];
        }
      });
      return next;
    });

    // Re-validate quantities against updated availableQty
    setValidationErrors(prev => {
      const newErrors = { ...prev };
      updated.forEach(item => {
        if (item.isDeleted) return;
        const rowErrors = { ...(newErrors[item._id] || {}) };
        const qty = Number(item.quantity || 0);
        if (qty > Number(item.availableQty || 0)) {
          rowErrors.quantity = `Quantity (${qty}) exceeds available stock (${item.availableQty || 0})`;
        } else if (rowErrors.quantity && rowErrors.quantity.includes('exceeds available stock')) {
          delete rowErrors.quantity;
        }
        if (Object.keys(rowErrors).length > 0) {
          newErrors[item._id] = rowErrors;
        } else {
          delete newErrors[item._id];
        }
      });
      return newErrors;
    });
  };

  const showAlert = (message, type) => {
    setAlert({ show: true, message, type });
    if (type !== 'error') {
      setTimeout(() => setAlert({ show: false, message: '', type: '' }), 4000);
    }
  };

  // Cell keydown spreadsheet navigation
  const handleKeyDown = (e, rowIndex, colKey) => {
    const colIndex = columns.indexOf(colKey);

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (rowIndex > 0) {
        document.getElementById(`cell-${rowIndex - 1}-${colKey}`)?.focus();
      }
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (rowIndex < activeItems.length - 1) {
        document.getElementById(`cell-${rowIndex + 1}-${colKey}`)?.focus();
      }
    } else if (e.key === 'ArrowLeft') {
      const isStart = e.target.selectionStart === 0 || e.target.selectionStart === undefined;
      if (isStart || e.target.type === 'date' || e.target.tagName === 'SELECT') {
        e.preventDefault();
        if (colIndex > 0) {
          const prevCol = columns[colIndex - 1];
          document.getElementById(`cell-${rowIndex}-${prevCol}`)?.focus();
        }
      }
    } else if (e.key === 'ArrowRight') {
      const isEnd = e.target.selectionStart === e.target.value?.length || e.target.selectionStart === undefined;
      if (isEnd || e.target.type === 'date' || e.target.tagName === 'SELECT') {
        e.preventDefault();
        if (colIndex < columns.length - 1) {
          const nextCol = columns[colIndex + 1];
          document.getElementById(`cell-${rowIndex}-${nextCol}`)?.focus();
        }
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (rowIndex < activeItems.length - 1) {
        document.getElementById(`cell-${rowIndex + 1}-${colKey}`)?.focus();
      }
    }
  };

  // Handle cell values edits
  const handleCellChange = (rowId, colKey, value) => {
    const updated = [...items];
    const targetIdx = items.findIndex(item => item._id === rowId);
    if (targetIdx === -1) return;

    updated[targetIdx][colKey] = value;

    const original = originalItems.find(item => item._id === rowId);
    const origQty = original ? Number(original.quantity || 0) : 0;

    // Location changed in line item
    if (colKey === 'locationId') {
      const { availableQty, applicablePrice } = getStockAndPriceForContext(
        updated[targetIdx].productId,
        updated[targetIdx].expiry,
        value,
        origQty
      );
      updated[targetIdx].availableQty = availableQty;
      if (applicablePrice !== null && applicablePrice > 0 && (!updated[targetIdx].sellingPrice || updated[targetIdx].sellingPrice === original?.sellingPrice)) {
        updated[targetIdx].sellingPrice = applicablePrice;
      }

      // Check if all active rows now share the same location
      const activeRows = updated.filter(i => !i.isDeleted);
      const allSame = activeRows.length > 0 && activeRows.every(i => String(i.locationId) === String(value));
      if (allSame) {
        const selLoc = locations.find(l => String(l._id) === String(value));
        setDocLocationId(value);
        if (selLoc) {
          setDocLocationName(selLoc.name);
          if (selLoc.trainerName) setTrainerName(selLoc.trainerName);
          if (selLoc.doctorName) setVeterinarian(selLoc.doctorName);
        }
        setDocLocationChanged(String(value) !== String(originalDocLocationId));
      }
    }

    setItems(updated);

    // Validate cell value
    let errorMsg = '';
    if (colKey === 'quantity') {
      const qty = parseInt(value, 10);
      if (Number.isNaN(qty) || qty < 0) {
        errorMsg = 'Quantity cannot be negative';
      } else if (qty > Number(updated[targetIdx].availableQty || 0)) {
        errorMsg = `Quantity (${qty}) exceeds available stock (${updated[targetIdx].availableQty || 0})`;
      }
    } else if (colKey === 'sellingPrice') {
      const price = parseFloat(value);
      if (Number.isNaN(price) || price < 0) {
        errorMsg = 'Price cannot be negative';
      }
    } else if (colKey === 'discountPercentage') {
      const disc = parseFloat(value);
      if (Number.isNaN(disc) || disc < 0 || disc > 100) {
        errorMsg = 'Discount % must be 0 to 100';
      }
    } else if (colKey === 'locationId') {
      const qty = Number(updated[targetIdx].quantity || 0);
      if (qty > Number(updated[targetIdx].availableQty || 0)) {
        errorMsg = `Quantity (${qty}) exceeds available stock (${updated[targetIdx].availableQty || 0})`;
      }
    }

    setValidationErrors(prev => {
      const rowErrors = { ...prev[rowId], [colKey === 'locationId' ? 'quantity' : colKey]: errorMsg };
      if (!errorMsg) delete rowErrors[colKey === 'locationId' ? 'quantity' : colKey];

      const newErrors = { ...prev, [rowId]: rowErrors };
      if (Object.keys(rowErrors).length === 0) delete newErrors[rowId];
      return newErrors;
    });

    // Check if row changed from original
    let rowChanged = false;
    if (!original) {
      rowChanged = true;
    } else {
      for (const col of columns) {
        if (String(updated[targetIdx][col] ?? '') !== String(original[col] ?? '')) {
          rowChanged = true;
          break;
        }
      }
    }

    setDirtyRows(prev => {
      const next = { ...prev };
      if (rowChanged || updated[targetIdx].isDeleted) {
        next[rowId] = true;
      } else {
        delete next[rowId];
      }
      return next;
    });
  };

  // Product selection from Stock Out inventory dropdown
  // Mirrors handleSelectStock in Stockout.jsx — fills ALL inventory-derived fields
  const handleProductChange = (rowId, stockEntry) => {
    const updated = [...items];
    const targetIdx = items.findIndex(item => item._id === rowId);
    if (targetIdx === -1) return;

    updated[targetIdx].productId = stockEntry.productId;
    updated[targetIdx].stockId = stockEntry.stockId;   // needed by bulkUpdate to deduct correct batch
    updated[targetIdx].stockBalanceId = stockEntry.stockBalanceId;
    updated[targetIdx].stockBalanceIds = stockEntry.stockBalanceIds || (stockEntry.stockBalanceId ? [stockEntry.stockBalanceId] : []);
    updated[targetIdx].batchNumber = stockEntry.batchNumber || '';
    updated[targetIdx].groupId = stockEntry.groupId || null;
    updated[targetIdx].name = stockEntry.name;
    updated[targetIdx].companyName = stockEntry.companyName || '-';
    updated[targetIdx].unit = stockEntry.unit || '-';
    updated[targetIdx].expiry = stockEntry.expiry
      ? moment(stockEntry.expiry).format('YYYY-MM-DD')
      : '';
    updated[targetIdx].sellingPrice = stockEntry.sellingPrice ?? 0;
    updated[targetIdx].availableQty = stockEntry.availableQty ?? 0;
    setItems(updated);

    const qty = Number(updated[targetIdx].quantity || 0);
    const avail = Number(stockEntry.availableQty || 0);
    if (qty > avail) {
      setValidationErrors(prev => ({
        ...prev,
        [rowId]: {
          ...(prev[rowId] || {}),
          quantity: `Quantity (${qty}) exceeds available stock (${avail})`
        }
      }));
    } else {
      setValidationErrors(prev => {
        const rowErrors = { ...(prev[rowId] || {}) };
        if (rowErrors.quantity && rowErrors.quantity.includes('exceeds available stock')) {
          delete rowErrors.quantity;
        }
        const next = { ...prev, [rowId]: rowErrors };
        if (Object.keys(rowErrors).length === 0) delete next[rowId];
        return next;
      });
    }

    setDirtyRows(prev => ({ ...prev, [rowId]: true }));
  };

  // Delete Confirm Triggers
  const triggerDelete = (rowId) => {
    setRowIdxToDelete(rowId);
    setShowDeleteModal(true);
  };

  const confirmDelete = () => {
    if (rowIdxToDelete !== null) {
      const updated = [...items];
      const targetIdx = items.findIndex(item => item._id === rowIdxToDelete);
      if (targetIdx !== -1) {
        updated[targetIdx].isDeleted = true;
        setItems(updated);

        setDirtyRows(prev => ({
          ...prev,
          [rowIdxToDelete]: true
        }));
      }
    }
    setShowDeleteModal(false);
    setRowIdxToDelete(null);
  };

  const handleSaveAll = async () => {
    if (Object.keys(validationErrors).length > 0) {
      showAlert('Please fix all validation errors before saving.', 'error');
      return;
    }

    const modifiedList = items.filter(item => dirtyRows[item._id]);
    if (modifiedList.length === 0 && !docDateChanged && !docLocationChanged) {
      showAlert('No modifications detected.', 'default');
      return;
    }

    if (docDateChanged) {
      if (!docDate) {
        showAlert('Document Date Created is required.', 'error');
        return;
      }
      if (isNaN(new Date(docDate).getTime())) {
        showAlert('Invalid Date Created value.', 'error');
        return;
      }
    }

    // Validate entries before saving
    for (const item of modifiedList) {
      if (item.isDeleted) continue;
      if (!item.productId) {
        showAlert('Product selection is required for all rows.', 'error');
        return;
      }
      if (Number(item.quantity) <= 0) {
        showAlert(`Quantity must be greater than 0 for "${item.name || 'Unnamed'}".`, 'error');
        return;
      }
      if (Number(item.quantity) > Number(item.availableQty || 0)) {
        showAlert(`Quantity for "${item.name || 'Unnamed'}" exceeds available inventory stock of ${item.availableQty || 0}.`, 'error');
        return;
      }
      if (isAdmin && Number(item.sellingPrice) < 0) {
        showAlert(`Selling price cannot be negative for "${item.name || 'Unnamed'}".`, 'error');
        return;
      }
    }

    try {
      setSaving(true);
      const locToUse = docLocationId || modifiedList.find(i => i.locationId)?.locationId || items.find(i => i.locationId)?.locationId || originalDocLocationId || locations[0]?._id || '';

      let headerUpdateSuccess = true;
      if (docDateChanged || docLocationChanged) {
        try {
          const patchPayload = {};
          if (docDateChanged && docDate) {
            patchPayload.documentDate = docDate;
            patchPayload.date = docDate;
          }
          if (locToUse) {
            patchPayload.location = locToUse;
            patchPayload.locationId = locToUse;
          }
          const dateRes = await axios.patch(
            `${process.env.REACT_APP_DEVELOPMENT}/api/stockOut/documents/${docNo}`,
            patchPayload,
            { headers: { token } }
          );
          if (dateRes.data?.msg !== 'success') {
            headerUpdateSuccess = false;
            showAlert(dateRes.data?.result || 'Failed to update document header.', 'error');
          }
        } catch (e) {
          headerUpdateSuccess = false;
          console.error("Error updating document header:", e);
          showAlert(e.response?.data?.result || 'Failed to update document header.', 'error');
        }
      }

      if (!headerUpdateSuccess) {
        setSaving(false);
        return;
      }

      if (modifiedList.length > 0) {
        const res = await axios.post(
          `${process.env.REACT_APP_DEVELOPMENT}/api/stockOut/stockOutBulkUpdate`,
          {
            docNo: parseInt(docNo, 10),
            updates: modifiedList,
            location: locToUse,
            locationId: locToUse,
            date: docDate,
            documentDate: docDate
          },
          { headers: { token } }
        );

        if (res.data?.msg === 'success') {
          showAlert(`✔ Stock Out Document #${docNo} saved successfully.`, 'success');
          setDirtyRows({});
          setDocDateChanged(false);
          setDocLocationChanged(false);
          setOriginalDocLocationId(locToUse);
          await fetchData();
        } else {
          showAlert(res.data?.result || 'Failed to update records.', 'error');
        }
      } else if (docDateChanged || docLocationChanged) {
        showAlert(`✔ Stock Out Document #${docNo} details updated successfully.`, 'success');
        setDirtyRows({});
        setDocDateChanged(false);
        setDocLocationChanged(false);
        setOriginalDocLocationId(locToUse);
        await fetchData();
      }
    } catch (err) {
      console.error(err);
      showAlert(err.response?.data?.result || 'Internal server error during save.', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleAddProduct = () => {
    // Clear search filter to ensure the new row is visible
    setSearchQuery('');

    const locToUse = docLocationId || items.find(i => i.locationId)?.locationId || locations[0]?._id || '';
    const newItem = {
      _id: `new_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
      name: '',
      companyName: '-',
      unit: '-',
      productId: '',
      stockBalanceId: null,
      stockBalanceIds: [],
      batchNumber: '',
      groupId: null,
      expiry: '',
      quantity: 0,
      sellingPrice: 0,
      discountPercentage: 0,
      locationId: locToUse,
      availableQty: 0,
      isDeleted: false,
      isNew: true
    };

    setItems(prev => {
      const next = [...prev, newItem];
      const activeCount = next.filter(item => !item.isDeleted).length;
      const lastPage = Math.max(1, Math.ceil(activeCount / pageSize));
      setPage(lastPage);
      return next;
    });

    setDirtyRows(prev => ({
      ...prev,
      [newItem._id]: true
    }));
  };

  const handlePrintPDF = async () => {
    if (hasUnsavedChanges) {
      showAlert('Please save all changes before printing the PDF.', 'error');
      return;
    }

    try {
      setSaving(true);
      const pdfItems = activeItems.map(item => {
        const qty = Number(item.quantity || 0);
        const price = Number(item.sellingPrice || 0);
        const itemTotal = qty * price;
        const discPct = Number(item.discountPercentage || 0);
        const discAmt = (itemTotal * discPct) / 100;
        const netTotal = itemTotal - discAmt;
        return {
          productId: item.productId,
          productName: item.companyName && item.companyName !== '-' ? `${item.name} (${item.companyName})` : item.name,
          unit: item.unit || '',
          quantity: qty,
          sellingPrice: price,
          discountPercentage: discPct,
          discountAmount: discAmt,
          itemTotal: itemTotal,
          netTotal: netTotal
        };
      });

      const payload = {
        docNo: parseInt(docNo, 10),
        date: docDate,
        locationId: docLocationId || activeItems[0]?.locationId,
        locationName: docLocationName || locations.find(l => l._id === (docLocationId || activeItems[0]?.locationId))?.name || 'Unknown',
        trainerName,
        storeIncharge,
        takenBy,
        veterinarian,
        comments,
        items: pdfItems
      };

      const res = await axios.post(
        `${process.env.REACT_APP_DEVELOPMENT}/api/stockOutPdf`,
        payload,
        { headers: { token } }
      );

      if (res.data?.success && res.data.data?._id) {
        navigate(`/stockoutpdf/${res.data.data._id}?autoPrint=true`);
      } else {
        showAlert('Failed to generate print document.', 'error');
      }
    } catch (err) {
      console.error(err);
      showAlert('Error preparing PDF print document.', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleBack = () => {
    if (hasUnsavedChanges) {
      setNextPath(-1);
      setShowBlockerModal(true);
    } else {
      navigate(-1);
    }
  };

  const handleBlockerChoice = async (action) => {
    setShowBlockerModal(false);
    if (nextPath === null) return;

    if (action === 'save') {
      await handleSaveAll();
      if (nextPath === -1) {
        navigate(-1);
      } else {
        navigate(nextPath);
      }
    } else if (action === 'discard') {
      setDirtyRows({});
      setDocDateChanged(false);
      setDocLocationChanged(false);
      if (nextPath === -1) {
        navigate(-1);
      } else {
        navigate(nextPath);
      }
    }
    setNextPath(null);
  };

  // Only display active (not soft-deleted) rows
  const activeItems = useMemo(() => items.filter(item => !item.isDeleted), [items]);

  // Instant local filtering
  const filteredItems = useMemo(() => {
    if (!searchQuery) return activeItems;
    const q = searchQuery.toLowerCase();
    return activeItems.filter(item =>
      item.name.toLowerCase().includes(q) ||
      item.companyName.toLowerCase().includes(q)
    );
  }, [searchQuery, activeItems]);

  // Paginated items
  const paginatedItems = useMemo(() => {
    const startIndex = (page - 1) * pageSize;
    return filteredItems.slice(startIndex, startIndex + pageSize);
  }, [filteredItems, page]);

  const totalPages = Math.ceil(filteredItems.length / pageSize);

  // Dynamic aggregates
  const totalQuantity = activeItems.reduce((sum, item) => sum + Number(item.quantity || 0), 0);
  const totalSubTotal = activeItems.reduce((sum, item) => sum + (Number(item.quantity || 0) * Number(item.sellingPrice || 0)), 0);
  const totalDiscount = activeItems.reduce((sum, item) => {
    const itemTotal = Number(item.quantity || 0) * Number(item.sellingPrice || 0);
    const discPct = Number(item.discountPercentage || 0);
    return sum + ((itemTotal * discPct) / 100);
  }, 0);
  const grandTotal = totalSubTotal - totalDiscount;

  return (
    <div className="ph-page space-y-6">
      {/* Header */}
      <PageHeader
        title={`Stock Out Excel Editor — Doc #${docNo}`}
        subtitle="Spreadsheet style outbound bulk-editing, fast keystrokes, inline validation"
        badge={
          <Badge variant="teal" className="ml-2 font-mono">
            Doc #{docNo}
          </Badge>
        }
      >
        <div className="flex items-center gap-3">
          <Button
            variant="outline"
            size="sm"
            onClick={handleBack}
            className="border-[var(--ph-border)] hover:bg-[var(--ph-surface-2)] text-xs"
          >
            <ArrowLeft className="h-3.5 w-3.5 mr-1" />
            Back
          </Button>

          <div className="flex items-center gap-3 bg-[var(--ph-surface)] px-3 py-1 rounded-lg border border-[var(--ph-border)] text-xs">
            <div className="text-right">
              <div className="text-[10px] text-[var(--ph-text-secondary)] uppercase font-semibold">Subtotal</div>
              <div className="text-xs font-bold text-[var(--ph-text)] font-mono">QR {totalSubTotal.toFixed(2)}</div>
            </div>
            <div className="text-right border-l border-[var(--ph-border)] pl-3">
              <div className="text-[10px] text-amber-600 uppercase font-semibold">Discount</div>
              <div className="text-xs font-bold text-amber-600 font-mono">QR {totalDiscount.toFixed(2)}</div>
            </div>
            <div className="text-right border-l border-[var(--ph-border)] pl-3">
              <div className="text-[10px] text-rose-600 uppercase font-bold">Grand Total</div>
              <div className="text-sm font-black text-rose-600 font-mono">QR {grandTotal.toFixed(2)}</div>
            </div>
            <div className="text-right border-l border-[var(--ph-border)] pl-3">
              <div className="text-[10px] text-[var(--ph-text-secondary)] uppercase font-semibold">Total Qty</div>
              <div className="text-xs font-bold text-[var(--ph-text)] font-mono">{totalQuantity}</div>
            </div>
          </div>

          {hasUnsavedChanges && (
            <span className="text-xs font-semibold text-amber-700 bg-amber-50 dark:bg-amber-950/40 px-2.5 py-1 rounded-full border border-amber-300 animate-pulse">
              Unsaved ({Object.keys(dirtyRows).length + (docDateChanged ? 1 : 0)})
            </span>
          )}
          <Button
            onClick={handlePrintPDF}
            disabled={loading || saving}
            variant="outline"
            size="sm"
            className="border-[var(--ph-navy)] text-[var(--ph-navy)] hover:bg-[var(--ph-surface-2)] text-xs font-semibold gap-1.5"
          >
            <Printer className="h-3.5 w-3.5" />
            Print PDF
          </Button>
          <Button
            onClick={handleSaveAll}
            disabled={saving || !hasUnsavedChanges}
            size="sm"
            className="bg-[var(--ph-navy)] hover:bg-[var(--ph-navy-hover)] text-white text-xs font-semibold gap-1.5 shadow-sm"
          >
            <Save className="h-3.5 w-3.5" />
            {saving ? 'Saving...' : 'Save All Changes'}
          </Button>
        </div>
      </PageHeader>

      {alert.show && (
        <Alert variant={alert.type === 'error' ? 'destructive' : 'default'} className="border border-[var(--ph-border)]">
          <AlertDescription className="font-semibold text-xs">{alert.message}</AlertDescription>
        </Alert>
      )}

      {/* Document Information & Header Settings */}
      <Card className="ph-card shadow-sm border border-[var(--ph-border)]">
        <CardContent className="pt-6">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {/* Date Created / Document Date */}
            <div>
              <label className="block text-xs font-semibold text-gray-700 dark:text-gray-300 mb-1.5 flex items-center gap-1.5">
                <Calendar className="w-4 h-4 text-blue-600" />
                Date Created / Document Date *
              </label>
              <input
                type="datetime-local"
                value={docDate ? moment(docDate).format('YYYY-MM-DDTHH:mm') : ''}
                onChange={(e) => {
                  setDocDate(e.target.value);
                  setDocDateChanged(true);
                }}
                className="w-full h-10 px-3 text-sm border border-gray-300 dark:border-gray-600 rounded-lg shadow-sm bg-white dark:bg-gray-900 focus:ring-2 focus:ring-blue-500 focus:outline-none font-semibold text-gray-900 dark:text-gray-100"
              />
            </div>

            {/* Location */}
            <div>
              <label className="block text-xs font-semibold text-gray-700 dark:text-gray-300 mb-1.5 flex items-center justify-between">
                <span>Location *</span>
                {docLocationChanged && (
                  <span className="text-[10px] font-bold text-teal-700 bg-teal-100 dark:bg-teal-950/40 px-2 py-0.5 rounded-full border border-teal-300">
                    Location Modified
                  </span>
                )}
              </label>
              <select
                value={docLocationId}
                onChange={(e) => handleHeaderLocationChange(e.target.value)}
                className="w-full h-10 px-3 text-sm border border-gray-300 dark:border-gray-600 rounded-lg shadow-sm bg-white dark:bg-gray-900 focus:ring-2 focus:ring-blue-500 focus:outline-none text-gray-900 dark:text-gray-100"
              >
                <option value="">Select Location</option>
                {locations.map(loc => (
                  <option key={loc._id} value={loc._id}>{loc.name}</option>
                ))}
              </select>
            </div>

            {/* Document Date Preview */}
            <div className="flex items-center gap-4 bg-blue-50/60 dark:bg-blue-900/20 p-3 rounded-lg border border-blue-200 dark:border-blue-800">
              <div>
                <span className="text-xs text-blue-700 dark:text-blue-300 font-semibold block uppercase tracking-wider">Date Preview</span>
                <span className="text-sm font-bold text-blue-900 dark:text-blue-200">
                  {docDate && !isNaN(new Date(docDate).getTime())
                    ? moment(docDate).format('DD/MM/YYYY hh:mm A')
                    : 'Invalid Date'}
                </span>
              </div>
              {docDateChanged && (
                <span className="ml-auto text-xs font-bold text-amber-700 bg-amber-100 px-2.5 py-1 rounded-full border border-amber-300">
                  Date Modified
                </span>
              )}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Local Filter Bar */}
      <Card className="bg-white dark:bg-gray-800 shadow-sm border border-gray-200">
        <CardContent className="pt-6">
          <div className="flex items-center gap-4">
            <div className="flex-1">
              <Input
                icon={Search}
                placeholder="Instant filter by Product Name or Company..."
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setPage(1);
                }}
                clearable
                onClear={() => setSearchQuery('')}
              />
            </div>
            <Button variant="outline" onClick={fetchData} className="gap-1.5">
              <RefreshCw className="h-4 w-4" />
              Reload Grid
            </Button>
            <Button
              onClick={handleAddProduct}
              className="bg-blue-600 hover:bg-blue-700 text-white font-bold gap-1.5 px-4 shadow"
            >
              <Plus className="h-4 w-4" />
              Add Product
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Spreadsheet Grid */}
      <Card className="bg-white dark:bg-gray-800 shadow-lg border border-gray-200 rounded-lg overflow-hidden">
        <CardContent className="p-0">
          {loading ? (
            <div className="text-center py-16 text-gray-500 flex flex-col items-center gap-2">
              <div className="h-8 w-8 border-4 border-blue-600 border-t-transparent rounded-full animate-spin"></div>
              <span>Loading grid spreadsheet...</span>
            </div>
          ) : activeItems.length === 0 ? (
            <div className="text-center py-16 text-gray-500">
              <FileText className="h-12 w-12 mx-auto text-gray-300 mb-2" />
              No items found in this document.
            </div>
          ) : (
            <div className="overflow-x-auto select-none">
              <table className="w-full text-left border-collapse table-fixed">
                <thead className="bg-gray-100 dark:bg-gray-900 border-b border-gray-200">
                  <tr className="divide-x divide-gray-200 text-xs font-bold text-gray-700 uppercase tracking-wider">
                    <th className="w-12 text-center p-3">Row</th>
                    <th className="w-80 p-3">Product Name *</th>
                    <th className="w-36 p-3">Company</th>
                    <th className="w-20 p-3 text-center">Unit</th>
                    <th className="w-36 p-3">Expiry Date</th>
                    <th className="w-24 p-3 text-right">Quantity *</th>
                    <th className="w-28 p-3 text-right">Unit Price *</th>
                    <th className="w-28 p-3 text-right">Total</th>
                    <th className="w-24 p-3 text-right text-orange-700">Disc %</th>
                    <th className="w-28 p-3 text-right text-orange-700">Disc Amt</th>
                    <th className="w-28 p-3 text-right text-red-700">Net Total</th>
                    <th className="w-44 p-3">Location *</th>
                    <th className="w-24 text-center p-3">Status</th>
                    <th className="w-20 text-center p-3">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-200 text-sm">
                  {paginatedItems.map((item, idx) => {
                    const globalIdx = (page - 1) * pageSize + idx;
                    const isRowDirty = dirtyRows[item._id];
                    const isRowInvalid = validationErrors[item._id] && Object.keys(validationErrors[item._id]).length > 0;
                    const rowItemTotal = Number(item.quantity || 0) * Number(item.sellingPrice || 0);
                    const rowDiscPct = Number(item.discountPercentage || 0);
                    const rowDiscAmt = (rowItemTotal * rowDiscPct) / 100;
                    const rowNetTotal = rowItemTotal - rowDiscAmt;

                    return (
                      <tr
                        key={item._id}
                        className={`divide-x divide-gray-200 transition-colors ${isRowDirty
                            ? 'bg-blue-50 hover:bg-blue-100/60'
                            : isRowInvalid
                              ? 'bg-red-50/50 hover:bg-red-50'
                              : 'hover:bg-slate-50/70'
                          }`}
                      >
                        <td className="text-center text-xs font-semibold text-gray-400 p-2">
                          {globalIdx + 1}
                        </td>

                        {/* Product Selector — mirrors Stock Out page: shows inventory qty, expiry, price */}
                        <td className="p-1">
                          <StockOutProductDropdownCell
                            item={item}
                            stocks={stocks}
                            onSelect={(stockEntry) => handleProductChange(item._id, stockEntry)}
                            cellId={`cell-${globalIdx}-productId`}
                          />
                        </td>

                        <td className="p-2 text-gray-600 truncate">{item.companyName}</td>
                        <td className="p-2 text-center text-gray-600">{item.unit}</td>
                        {/* Expiry Date — editable in case product was changed or needs correction */}
                        <td className="p-1">
                          <input
                            id={`cell-${globalIdx}-expiry`}
                            type="date"
                            value={item.expiry || ''}
                            onKeyDown={(e) => handleKeyDown(e, globalIdx, 'expiry')}
                            onChange={(e) => handleCellChange(item._id, 'expiry', e.target.value)}
                            className="w-full h-8 px-2 border bg-transparent focus:bg-white focus:ring-2 focus:ring-blue-500 rounded focus:outline-none transition-all text-xs"
                          />
                        </td>
                        <td className="p-1">
                          <input
                            id={`cell-${globalIdx}-quantity`}
                            type="number"
                            value={item.quantity}
                            onKeyDown={(e) => handleKeyDown(e, globalIdx, 'quantity')}
                            onChange={(e) => handleCellChange(item._id, 'quantity', e.target.value)}
                            className={`w-full h-8 px-2 text-right border bg-transparent focus:bg-white focus:ring-2 focus:ring-blue-500 rounded focus:outline-none transition-all font-semibold ${validationErrors[item._id]?.quantity ? 'border-red-500 bg-red-50 text-red-700' : 'border-transparent text-gray-800'
                              }`}
                          />
                        </td>
                        <td className="p-1">
                          <input
                            id={`cell-${globalIdx}-sellingPrice`}
                            type="number"
                            step="0.01"
                            value={item.sellingPrice}
                            onKeyDown={(e) => handleKeyDown(e, globalIdx, 'sellingPrice')}
                            onChange={(e) => handleCellChange(item._id, 'sellingPrice', e.target.value)}
                            className={`w-full h-8 px-2 text-right border bg-transparent focus:bg-white focus:ring-2 focus:ring-blue-500 rounded focus:outline-none transition-all ${validationErrors[item._id]?.sellingPrice ? 'border-red-500 bg-red-50 text-red-700' : 'border-transparent text-gray-800'
                              }`}
                          />
                        </td>
                        <td className="p-2 text-right text-gray-700 font-medium bg-gray-50/50">
                          QR {rowItemTotal.toFixed(2)}
                        </td>
                        <td className="p-1">
                          <input
                            id={`cell-${globalIdx}-discountPercentage`}
                            type="number"
                            min="0"
                            max="100"
                            step="any"
                            value={item.discountPercentage}
                            onKeyDown={(e) => handleKeyDown(e, globalIdx, 'discountPercentage')}
                            onChange={(e) => handleCellChange(item._id, 'discountPercentage', e.target.value)}
                            className={`w-full h-8 px-2 text-right border bg-orange-50/40 focus:bg-white focus:ring-2 focus:ring-orange-500 rounded focus:outline-none transition-all font-semibold text-orange-900 ${validationErrors[item._id]?.discountPercentage ? 'border-red-500 bg-red-50 text-red-700' : 'border-orange-200'
                              }`}
                            placeholder="0%"
                          />
                        </td>
                        <td className="p-2 text-right text-orange-700 font-medium bg-orange-50/20">
                          QR {rowDiscAmt.toFixed(2)}
                        </td>
                        <td className="p-2 text-right text-red-600 font-bold bg-red-50/30">
                          QR {rowNetTotal.toFixed(2)}
                        </td>
                        <td className="p-1">
                          <select
                            id={`cell-${globalIdx}-locationId`}
                            value={item.locationId}
                            onKeyDown={(e) => handleKeyDown(e, globalIdx, 'locationId')}
                            onChange={(e) => handleCellChange(item._id, 'locationId', e.target.value)}
                            className="w-full h-8 px-2 border-0 bg-transparent focus:bg-white focus:ring-2 focus:ring-blue-500 rounded focus:outline-none transition-all cursor-pointer"
                          >
                            <option value="">Select Location</option>
                            {locations.map(loc => (
                              <option key={loc._id} value={loc._id}>{loc.name}</option>
                            ))}
                          </select>
                        </td>
                        <td className="p-2 text-center">
                          {isRowDirty ? (
                            <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-blue-100 text-blue-800 border border-blue-200">
                              Modified
                            </span>
                          ) : isRowInvalid ? (
                            <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-red-100 text-red-800 border border-red-200">
                              Invalid
                            </span>
                          ) : (
                            <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-gray-100 text-gray-600 border border-gray-200">
                              Saved
                            </span>
                          )}
                        </td>
                        <td className="p-2 text-center">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => triggerDelete(item._id)}
                            className="h-7 w-7 p-0 text-red-500 hover:text-red-700 hover:bg-red-50"
                            title="Delete row"
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Pagination Footer */}
      {!loading && totalPages > 1 && (
        <div className="flex items-center justify-between bg-white p-4 border border-gray-200 rounded-lg">
          <div className="text-sm text-gray-500">
            Showing items {(page - 1) * pageSize + 1} to {Math.min(page * pageSize, filteredItems.length)} of {filteredItems.length}
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={page <= 1}
              onClick={() => setPage(p => p - 1)}
            >
              Previous
            </Button>
            <span className="text-sm font-semibold">
              Page {page} of {totalPages}
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={page >= totalPages}
              onClick={() => setPage(p => p + 1)}
            >
              Next
            </Button>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {showDeleteModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-65 backdrop-blur-sm transition-all duration-300">
          <div className="bg-white dark:bg-gray-800 rounded-xl shadow-2xl border border-gray-200 p-6 max-w-md w-full mx-4">
            <div className="flex items-center gap-3 text-red-600 mb-4">
              <Trash2 className="h-7 w-7" />
              <h3 className="text-xl font-bold">Delete Product</h3>
            </div>
            <p className="text-gray-600 dark:text-gray-300 mb-6 text-sm">
              Are you sure you want to delete this row?
            </p>
            <div className="flex items-center justify-end gap-2 border-t pt-4">
              <Button
                variant="outline"
                onClick={() => setShowDeleteModal(false)}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                onClick={confirmDelete}
                className="text-white bg-red-600 hover:bg-red-700 font-bold"
              >
                Delete
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Unsaved Changes Blocked Confirmation Overlay Modal */}
      {showBlockerModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-65 backdrop-blur-sm transition-all duration-300">
          <div className="bg-white dark:bg-gray-800 rounded-xl shadow-2xl border border-gray-200 p-6 max-w-md w-full mx-4">
            <div className="flex items-center gap-3 text-red-600 mb-4">
              <ShieldAlert className="h-7 w-7" />
              <h3 className="text-xl font-bold">Unsaved Changes!</h3>
            </div>
            <p className="text-gray-600 dark:text-gray-300 mb-6 text-sm">
              You have unsaved changes in this spreadsheet document. Do you want to save before leaving this page?
            </p>
            <div className="flex flex-col sm:flex-row items-stretch sm:justify-end gap-2 border-t pt-4">
              <Button
                variant="outline"
                onClick={() => {
                  setShowBlockerModal(false);
                  setNextPath(null);
                }}
                className="w-full sm:w-auto"
              >
                Cancel (Stay)
              </Button>
              <Button
                variant="destructive"
                onClick={() => handleBlockerChoice('discard')}
                className="w-full sm:w-auto text-white bg-red-600 hover:bg-red-700"
              >
                Discard Edits
              </Button>
              <Button
                onClick={() => handleBlockerChoice('save')}
                className="w-full sm:w-auto bg-blue-600 hover:bg-blue-700 text-white font-bold"
              >
                Save & Leave
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default StockOutDocExcelEdit;
