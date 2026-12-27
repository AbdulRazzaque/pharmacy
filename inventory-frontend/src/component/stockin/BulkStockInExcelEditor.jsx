import React, { useState, useEffect, useMemo, useCallback } from 'react';
import axios from 'axios';
import { Navigate, useNavigate } from 'react-router-dom';
import { Card, CardContent } from '../../components/ui/card';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Alert, AlertDescription } from '../../components/ui/alert';
import { ArrowLeft, Save, Trash2, ShieldAlert, RefreshCw, FileSpreadsheet, Search, Plus } from 'lucide-react';
import ProductDropdownCell from '../../components/ui/ProductDropdownCell';
import moment from 'moment';
import { getToken, getUserInfo, isSuperAdminRole } from '../../utils/auth';
import { PageHeader } from '../../components/ui/page-header';
import { Badge } from '../../components/ui/badge';

const PAGE_SIZE = 50;

const BulkStockInExcelEditor = () => {
  const navigate = useNavigate();
  const [items, setItems] = useState([]);
  const [originalItems, setOriginalItems] = useState([]);
  const [docs, setDocs] = useState([]);
  const [suppliers, setSuppliers] = useState([]);
  const [allProducts, setAllProducts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [alert, setAlert] = useState({ show: false, message: '', type: '' });

  // Row Delete Modal state
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [rowIdToDelete, setRowIdToDelete] = useState(null);

  // Dirty & validation states
  const [dirtyRows, setDirtyRows] = useState({});
  const [validationErrors, setValidationErrors] = useState({});

  // Navigation guard state
  const [nextPath, setNextPath] = useState(null);
  const [showBlockerModal, setShowBlockerModal] = useState(false);

  // Filter & Pagination
  const [searchQuery, setSearchQuery] = useState('');
  const [docFilter, setDocFilter] = useState('ALL');
  const [page, setPage] = useState(1);

  const isSuperAdmin = useMemo(() => isSuperAdminRole(), []);
  const isAdmin = useMemo(() => ['admin', 'superadmin'].includes((getUserInfo()?.role || '').toLowerCase()), []);
  const token = getToken();

  const columns = useMemo(() => {
    const cols = ['productId', 'expiry', 'quantity'];
    if (isAdmin) {
      cols.push('purchasingPrice', 'sellingPrice');
    }
    cols.push('supplier');
    return cols;
  }, [isAdmin]);

  const hasUnsavedChanges = useMemo(() => Object.keys(dirtyRows).length > 0, [dirtyRows]);

  const showAlert = useCallback((message, type) => {
    setAlert({ show: true, message, type });
    if (type !== 'error') {
      setTimeout(() => setAlert({ show: false, message: '', type: '' }), 4500);
    }
  }, []);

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

  // Intercept internal link clicks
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

  const fetchData = useCallback(async () => {
    try {
      setLoading(true);
      const authToken = getToken();
      const [bulkRes, supplierRes, productRes] = await Promise.all([
        axios.get(`${process.env.REACT_APP_DEVELOPMENT}/api/stockIn/getAllStockInBulk`, { headers: { token: authToken } }),
        axios.get(`${process.env.REACT_APP_DEVELOPMENT}/api/supplier/getAllSuppliers`, { headers: { token: authToken } }),
        axios.get(`${process.env.REACT_APP_DEVELOPMENT}/api/product/getAllProducts`, { headers: { token: authToken } }),
      ]);

      if (supplierRes.data?.msg === 'success') {
        setSuppliers(supplierRes.data.result || []);
      }
      if (productRes.data?.msg === 'success') {
        setAllProducts(productRes.data.result || []);
      }

      if (bulkRes.data?.msg === 'success') {
        const payload = bulkRes.data.result || {};
        const rawItems = payload.items || [];
        const mapped = rawItems.map((item) => ({
          _id: item._id,
          stockInHeaderId: item.stockInHeaderId,
          docNo: item.docNo,
          docDate: item.docDate,
          receivedBy: item.receivedBy || 'System',
          supplierDocNo: item.supplierDocNo || '',
          name: item.name || '',
          companyName: item.companyName || '-',
          unit: item.unit || '-',
          productId: item.productId,
          expiry: item.expiry ? moment.utc(item.expiry).format('YYYY-MM-DD') : '',
          quantity: item.quantity ?? 0,
          purchasingPrice: item.purchasingPrice ?? 0,
          sellingPrice: item.sellingPrice ?? 0,
          supplier: item.supplier ? String(item.supplier) : '',
          supplierName: item.supplierName || '',
          remarks: item.remarks || '',
          createdAt: item.createdAt,
          isDeleted: false,
          isNew: false,
        }));
        setItems(mapped);
        setOriginalItems(JSON.parse(JSON.stringify(mapped)));
        setDocs(payload.docs || []);
      } else {
        showAlert('Failed to retrieve bulk stock-in records.', 'error');
      }
    } catch (err) {
      console.error(err);
      showAlert(err.response?.data?.error || 'Error fetching bulk stock-in data.', 'error');
    } finally {
      setLoading(false);
    }
  }, [showAlert]);

  useEffect(() => {
    if (isSuperAdmin) {
      fetchData();
    }
  }, [fetchData, isSuperAdmin]);

  // Active (non-deleted) rows
  const activeItems = useMemo(() => items.filter((item) => !item.isDeleted), [items]);

  // Instant search + doc filter
  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return activeItems.filter((item) => {
      if (docFilter !== 'ALL' && String(item.docNo) !== String(docFilter)) {
        return false;
      }
      if (!q) return true;
      const suppLabel = (
        suppliers.find((s) => String(s._id) === String(item.supplier))?.name ||
        item.supplierName ||
        ''
      ).toLowerCase();
      return (
        String(item.docNo || '').includes(q) ||
        `doc #${item.docNo}`.toLowerCase().includes(q) ||
        (item.name || '').toLowerCase().includes(q) ||
        (item.companyName || '').toLowerCase().includes(q) ||
        suppLabel.includes(q)
      );
    });
  }, [activeItems, docFilter, searchQuery, suppliers]);

  const totalPages = Math.max(1, Math.ceil(filteredItems.length / PAGE_SIZE));

  const paginatedItems = useMemo(() => {
    const startIndex = (page - 1) * PAGE_SIZE;
    return filteredItems.slice(startIndex, startIndex + PAGE_SIZE);
  }, [filteredItems, page]);

  // Keyboard navigation across visible rows
  const handleKeyDown = (e, rowIndex, colKey) => {
    const colIndex = columns.indexOf(colKey);

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (rowIndex > 0) {
        document.getElementById(`bulk-cell-${rowIndex - 1}-${colKey}`)?.focus();
      }
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (rowIndex < filteredItems.length - 1) {
        document.getElementById(`bulk-cell-${rowIndex + 1}-${colKey}`)?.focus();
      }
    } else if (e.key === 'ArrowLeft') {
      const isStart = e.target.selectionStart === 0 || e.target.selectionStart === undefined;
      if (isStart || e.target.type === 'date' || e.target.tagName === 'SELECT') {
        e.preventDefault();
        if (colIndex > 0) {
          document.getElementById(`bulk-cell-${rowIndex}-${columns[colIndex - 1]}`)?.focus();
        }
      }
    } else if (e.key === 'ArrowRight') {
      const isEnd = e.target.selectionStart === e.target.value?.length || e.target.selectionStart === undefined;
      if (isEnd || e.target.type === 'date' || e.target.tagName === 'SELECT') {
        e.preventDefault();
        if (colIndex < columns.length - 1) {
          document.getElementById(`bulk-cell-${rowIndex}-${columns[colIndex + 1]}`)?.focus();
        }
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (rowIndex < filteredItems.length - 1) {
        document.getElementById(`bulk-cell-${rowIndex + 1}-${colKey}`)?.focus();
      }
    }
  };

  const handleCellChange = (rowId, colKey, value) => {
    const targetIdx = items.findIndex((item) => item._id === rowId);
    if (targetIdx === -1) return;

    const updated = [...items];
    const nextRow = { ...updated[targetIdx], [colKey]: value };
    if (colKey === 'docNo') {
      const matchedDoc = docs.find((d) => String(d.docNo) === String(value));
      nextRow.stockInHeaderId = matchedDoc ? matchedDoc._id : undefined;
      nextRow.docNo = value ? Number(value) : '';
    }
    updated[targetIdx] = nextRow;
    setItems(updated);

    // Inline validation
    let errorMsg = '';
    if (colKey === 'quantity') {
      const qty = parseInt(value, 10);
      if (Number.isNaN(qty) || qty <= 0) errorMsg = 'Quantity must be > 0';
    } else if (colKey === 'purchasingPrice' || colKey === 'sellingPrice') {
      const price = parseFloat(value);
      if (Number.isNaN(price) || price < 0) errorMsg = 'Price cannot be negative';
    } else if (colKey === 'expiry') {
      if (!value) errorMsg = 'Expiry date is required';
    }

    setValidationErrors((prev) => {
      const rowErrors = { ...prev[rowId], [colKey]: errorMsg };
      if (!errorMsg) delete rowErrors[colKey];
      const nextErrors = { ...prev, [rowId]: rowErrors };
      if (Object.keys(rowErrors).length === 0) delete nextErrors[rowId];
      return nextErrors;
    });

    const original = originalItems.find((item) => item._id === rowId);
    let rowChanged = false;
    if (!original) {
      rowChanged = true;
    } else {
      for (const col of columns) {
        if (String(nextRow[col] ?? '') !== String(original[col] ?? '')) {
          rowChanged = true;
          break;
        }
      }
    }

    setDirtyRows((prev) => {
      const next = { ...prev };
      if (rowChanged || nextRow.isDeleted) next[rowId] = true;
      else delete next[rowId];
      return next;
    });
  };

  const handleProductChange = (rowId, product) => {
    const targetIdx = items.findIndex((item) => item._id === rowId);
    if (targetIdx === -1) return;

    const updated = [...items];
    const row = { ...updated[targetIdx] };
    row.productId = product._id;
    row.name = product.name;
    row.companyName = product.companyName || '-';
    row.unit = product.unit || '-';
    if ((!row.purchasingPrice || Number(row.purchasingPrice) === 0) && product.purchasingPrice) {
      row.purchasingPrice = product.purchasingPrice;
    }
    if ((!row.sellingPrice || Number(row.sellingPrice) === 0) && product.sellingPrice) {
      row.sellingPrice = product.sellingPrice;
    }
    updated[targetIdx] = row;
    setItems(updated);

    setDirtyRows((prev) => ({ ...prev, [rowId]: true }));
  };

  const triggerDelete = (rowId) => {
    setRowIdToDelete(rowId);
    setShowDeleteModal(true);
  };

  const confirmDelete = () => {
    if (rowIdToDelete !== null) {
      const targetIdx = items.findIndex((item) => item._id === rowIdToDelete);
      if (targetIdx !== -1) {
        const updated = [...items];
        if (updated[targetIdx].isNew) {
          updated.splice(targetIdx, 1);
          setItems(updated);
          setDirtyRows((prev) => {
            const next = { ...prev };
            delete next[rowIdToDelete];
            return next;
          });
        } else {
          updated[targetIdx] = { ...updated[targetIdx], isDeleted: true };
          setItems(updated);
          setDirtyRows((prev) => ({ ...prev, [rowIdToDelete]: true }));
        }
      }
    }
    setShowDeleteModal(false);
    setRowIdToDelete(null);
  };

  const handleAddProduct = () => {
    setSearchQuery('');
    const targetDoc =
      docFilter !== 'ALL'
        ? docs.find((d) => String(d.docNo) === String(docFilter))
        : docs[0];

    const newItem = {
      _id: `new_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
      stockInHeaderId: targetDoc?._id,
      docNo: targetDoc?.docNo || '',
      docDate: targetDoc?.date || new Date(),
      receivedBy: 'Admin',
      supplierDocNo: targetDoc?.supplierDocNo || '',
      name: '',
      companyName: '-',
      unit: '-',
      productId: '',
      expiry: '',
      quantity: 0,
      purchasingPrice: 0,
      sellingPrice: 0,
      supplier: targetDoc?.supplier?._id || targetDoc?.supplier || suppliers[0]?._id || '',
      isDeleted: false,
      isNew: true,
    };

    setItems((prev) => [newItem, ...prev]);
    setPage(1);
    setDirtyRows((prev) => ({ ...prev, [newItem._id]: true }));
  };

  const handleSaveAll = async () => {
    if (Object.keys(validationErrors).length > 0) {
      showAlert('Please fix all validation errors before saving.', 'error');
      return;
    }

    const modifiedList = items.filter((item) => dirtyRows[item._id]);
    if (modifiedList.length === 0) {
      showAlert('No modifications detected.', 'default');
      return;
    }

    for (const item of modifiedList) {
      if (item.isDeleted) continue;
      if (!item.productId) {
        showAlert('Product selection is required for all active rows.', 'error');
        return;
      }
      if (!item.docNo) {
        showAlert(`Document # is required for "${item.name || 'New Row'}".`, 'error');
        return;
      }
      if (Number(item.quantity) <= 0) {
        showAlert(`Quantity must be greater than 0 for "${item.name || 'Unnamed'}".`, 'error');
        return;
      }
      if (isAdmin) {
        if (Number(item.purchasingPrice) < 0) {
          showAlert(`Purchase price cannot be negative for "${item.name || 'Unnamed'}".`, 'error');
          return;
        }
        if (Number(item.sellingPrice) < 0) {
          showAlert(`Selling price cannot be negative for "${item.name || 'Unnamed'}".`, 'error');
          return;
        }
      }
      if (!item.expiry) {
        showAlert(`Expiry date is required for "${item.name || 'Unnamed'}".`, 'error');
        return;
      }
    }

    try {
      setSaving(true);
      const res = await axios.post(
        `${process.env.REACT_APP_DEVELOPMENT}/api/stockIn/stockInBulkUpdateAll`,
        { updates: modifiedList },
        { headers: { token } }
      );

      if (res.data?.msg === 'success') {
        showAlert(`✔ ${res.data.count || modifiedList.length} row(s) saved across documents successfully.`, 'success');
        setDirtyRows({});
        await fetchData();
      } else {
        showAlert(res.data?.result || 'Failed to update records.', 'error');
      }
    } catch (err) {
      console.error(err);
      showAlert(err.response?.data?.result || err.response?.data?.error || 'Internal server error during save.', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleBack = () => {
    if (hasUnsavedChanges) {
      setNextPath(-1);
      setShowBlockerModal(true);
    } else {
      navigate('/dashboard/stockin-docs');
    }
  };

  const handleBlockerChoice = async (action) => {
    setShowBlockerModal(false);
    if (nextPath === null) return;

    if (action === 'save') {
      await handleSaveAll();
      if (nextPath === -1) navigate('/dashboard/stockin-docs');
      else navigate(nextPath);
    } else if (action === 'discard') {
      setDirtyRows({});
      if (nextPath === -1) navigate('/dashboard/stockin-docs');
      else navigate(nextPath);
    }
    setNextPath(null);
  };

  // Summary metrics
  const totalDocsLoaded = useMemo(() => {
    const uniq = new Set(activeItems.map((i) => i.docNo).filter(Boolean));
    return Math.max(docs.length, uniq.size);
  }, [activeItems, docs.length]);

  const totalQuantity = useMemo(
    () => activeItems.reduce((sum, item) => sum + Number(item.quantity || 0), 0),
    [activeItems]
  );

  const totalValue = useMemo(
    () => activeItems.reduce((sum, item) => sum + Number(item.quantity || 0) * Number(item.purchasingPrice || 0), 0),
    [activeItems]
  );

  if (!isSuperAdmin) {
    return <Navigate to="/dashboard/stockin-docs" replace />;
  }

  return (
    <div className="ph-page space-y-6">
      <PageHeader
        title="All Stock In Documents — Excel Editor"
        subtitle="Unified spreadsheet editor across all inbound receipt documents"
        badge={
          <Badge variant="teal" className="ml-2 font-mono">
            {totalDocsLoaded} Docs · {activeItems.length} Items
          </Badge>
        }
      >
        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant="outline"
            size="sm"
            onClick={handleBack}
            className="border-[var(--ph-border)] hover:bg-[var(--ph-surface-2)] text-xs"
          >
            <ArrowLeft className="h-3.5 w-3.5 mr-1" />
            Back
          </Button>

          <div className="text-right px-3 py-1 bg-[var(--ph-surface)] border border-[var(--ph-border)] rounded-lg">
            <div className="text-[10px] text-[var(--ph-text-secondary)] uppercase font-semibold">Docs / Items</div>
            <div className="text-sm font-bold text-[var(--ph-text)] font-mono">
              {totalDocsLoaded} / {activeItems.length}
            </div>
          </div>

          {isAdmin && (
            <div className="text-right px-3 py-1 bg-[var(--ph-surface)] border border-[var(--ph-border)] rounded-lg">
              <div className="text-[10px] text-[var(--ph-text-secondary)] uppercase font-semibold">Total Value</div>
              <div className="text-sm font-bold text-emerald-600 font-mono">QR {totalValue.toFixed(2)}</div>
            </div>
          )}

          <div className="text-right px-3 py-1 bg-[var(--ph-surface)] border border-[var(--ph-border)] rounded-lg">
            <div className="text-[10px] text-[var(--ph-text-secondary)] uppercase font-semibold">Total Qty</div>
            <div className="text-sm font-bold text-[var(--ph-text)] font-mono">{totalQuantity.toLocaleString()}</div>
          </div>

          {hasUnsavedChanges && (
            <span className="text-xs font-semibold text-blue-700 bg-blue-50 dark:bg-blue-950/40 px-2.5 py-1 rounded-full border border-blue-300 animate-pulse">
              Modified ({Object.keys(dirtyRows).length})
            </span>
          )}

          <Button
            size="sm"
            onClick={handleSaveAll}
            disabled={saving || !hasUnsavedChanges}
            className="bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-xs shadow-sm"
          >
            <Save className="h-3.5 w-3.5 mr-1" />
            {saving ? 'Saving...' : 'Save All Changes'}
          </Button>
        </div>
      </PageHeader>

      {alert.show && (
        <Alert variant={alert.type === 'error' ? 'destructive' : 'default'} className="border border-[var(--ph-border)]">
          <AlertDescription className="font-semibold text-xs">{alert.message}</AlertDescription>
        </Alert>
      )}

      {/* Filter & Toolbar */}
      <Card className="ph-card shadow-sm border border-[var(--ph-border)]">
        <CardContent className="p-3">
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
            <div className="flex-1">
              <Input
                icon={Search}
                placeholder="Instant filter by Doc #, Product Name, Company, Supplier..."
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setPage(1);
                }}
                className="h-8 text-xs bg-[var(--ph-surface)] border-[var(--ph-border)]"
                clearable
                onClear={() => {
                  setSearchQuery('');
                  setPage(1);
                }}
              />
            </div>

            <select
              value={docFilter}
              onChange={(e) => {
                setDocFilter(e.target.value);
                setPage(1);
              }}
              className="h-8 px-2.5 text-xs rounded-md border border-[var(--ph-border)] bg-[var(--ph-surface)] text-[var(--ph-text)] focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              <option value="ALL">All Documents ({docs.length})</option>
              {docs.map((d) => (
                <option key={d.docNo} value={String(d.docNo)}>
                  Doc #{d.docNo} — {moment(d.date).format('DD/MM/YYYY')} ({d.itemCount} items)
                </option>
              ))}
            </select>

            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setDirtyRows({});
                setValidationErrors({});
                fetchData();
              }}
              className="h-8 text-xs gap-1.5 border-[var(--ph-border)]"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Reload Grid
            </Button>

            <Button
              size="sm"
              onClick={handleAddProduct}
              className="h-8 bg-[var(--ph-navy)] hover:bg-[var(--ph-navy-hover)] text-white text-xs font-semibold gap-1.5 shadow-sm"
            >
              <Plus className="h-3.5 w-3.5" />
              Add Product
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Unified Excel Grid */}
      <Card className="ph-card shadow-sm border border-[var(--ph-border)] overflow-hidden">
        <CardContent className="p-0">
          {loading ? (
            <div className="text-center py-16 text-gray-500 flex flex-col items-center gap-2">
              <div className="h-8 w-8 border-4 border-blue-600 border-t-transparent rounded-full animate-spin"></div>
              <span>Loading all stock-in documents...</span>
            </div>
          ) : filteredItems.length === 0 ? (
            <div className="text-center py-16 text-gray-500">
              <FileSpreadsheet className="h-12 w-12 mx-auto text-gray-300 mb-2" />
              No matching line items found.
            </div>
          ) : (
            <div className="overflow-x-auto select-none">
              <table className="w-full text-left border-collapse table-fixed">
                <thead className="bg-gray-100 dark:bg-gray-900 border-b border-gray-200 sticky top-0 z-10">
                  <tr className="divide-x divide-gray-200 text-xs font-bold text-gray-700 uppercase tracking-wider">
                    <th className="w-28 text-center p-3">Doc #</th>
                    <th className="w-14 text-center p-3">Row</th>
                    <th className="w-72 p-3">Product Name *</th>
                    <th className="w-36 p-3">Company</th>
                    <th className="w-24 p-3 text-center">Unit</th>
                    <th className="w-40 p-3">Expiry Date *</th>
                    <th className="w-24 p-3 text-right">Quantity *</th>
                    {isAdmin && <th className="w-28 p-3 text-right">Purch. Price *</th>}
                    {isAdmin && <th className="w-28 p-3 text-right">Selling Price *</th>}
                    <th className="w-44 p-3">Supplier</th>
                    <th className="w-24 text-center p-3">Status</th>
                    <th className="w-20 text-center p-3">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-200 text-sm">
                  {paginatedItems.map((item, idx) => {
                    const globalIdx = (page - 1) * PAGE_SIZE + idx;
                    const isRowDirty = Boolean(dirtyRows[item._id]);
                    const isRowInvalid = Boolean(validationErrors[item._id] && Object.keys(validationErrors[item._id]).length > 0);

                    return (
                      <tr
                        key={item._id}
                        className={`divide-x divide-gray-200 transition-colors ${
                          isRowInvalid
                            ? 'bg-red-50/60 hover:bg-red-50'
                            : isRowDirty
                            ? 'bg-blue-50 hover:bg-blue-100/70'
                            : 'hover:bg-slate-50/70'
                        }`}
                      >
                        {/* Doc # */}
                        <td className="p-1.5 text-center">
                          {item.isNew ? (
                            <select
                              value={item.docNo}
                              onChange={(e) => handleCellChange(item._id, 'docNo', e.target.value)}
                              className="w-full h-7 px-1 text-xs font-mono border border-blue-300 rounded bg-white text-blue-800"
                            >
                              {docs.map((d) => (
                                <option key={d.docNo} value={d.docNo}>
                                  Doc #{d.docNo}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <button
                              type="button"
                              onClick={() => navigate(`/dashboard/stockin-docs/${item.docNo}`)}
                              title={`Open Doc #${item.docNo} single editor`}
                              className="inline-flex items-center px-2 py-0.5 rounded font-mono text-xs font-semibold bg-teal-50 text-teal-800 border border-teal-200 hover:bg-teal-100"
                            >
                              Doc #{item.docNo}
                            </button>
                          )}
                        </td>

                        <td className="text-center text-xs font-semibold text-gray-400 p-2">
                          {globalIdx + 1}
                        </td>

                        <td className="p-1">
                          <ProductDropdownCell
                            item={item}
                            allProducts={allProducts}
                            onSelect={(product) => handleProductChange(item._id, product)}
                            cellId={`bulk-cell-${globalIdx}-productId`}
                            accentColor="blue"
                          />
                        </td>

                        <td className="p-2 text-gray-600 truncate" title={item.companyName}>
                          {item.companyName}
                        </td>

                        <td className="p-2 text-center text-gray-600">
                          {item.unit}
                        </td>

                        <td className="p-1">
                          <input
                            id={`bulk-cell-${globalIdx}-expiry`}
                            type="date"
                            value={item.expiry}
                            onKeyDown={(e) => handleKeyDown(e, globalIdx, 'expiry')}
                            onChange={(e) => handleCellChange(item._id, 'expiry', e.target.value)}
                            className={`w-full h-8 px-2 border bg-transparent focus:bg-white focus:ring-2 focus:ring-blue-500 rounded focus:outline-none transition-all ${
                              validationErrors[item._id]?.expiry ? 'border-red-500 bg-red-50' : 'border-transparent'
                            }`}
                          />
                        </td>

                        <td className="p-1">
                          <input
                            id={`bulk-cell-${globalIdx}-quantity`}
                            type="number"
                            value={item.quantity}
                            onKeyDown={(e) => handleKeyDown(e, globalIdx, 'quantity')}
                            onChange={(e) => handleCellChange(item._id, 'quantity', e.target.value)}
                            className={`w-full h-8 px-2 text-right border bg-transparent focus:bg-white focus:ring-2 focus:ring-blue-500 rounded focus:outline-none transition-all font-semibold ${
                              validationErrors[item._id]?.quantity ? 'border-red-500 bg-red-50 text-red-700' : 'border-transparent text-gray-800'
                            }`}
                          />
                        </td>

                        {isAdmin && (
                          <td className="p-1">
                            <input
                              id={`bulk-cell-${globalIdx}-purchasingPrice`}
                              type="number"
                              step="0.01"
                              value={item.purchasingPrice}
                              onKeyDown={(e) => handleKeyDown(e, globalIdx, 'purchasingPrice')}
                              onChange={(e) => handleCellChange(item._id, 'purchasingPrice', e.target.value)}
                              className={`w-full h-8 px-2 text-right border bg-transparent focus:bg-white focus:ring-2 focus:ring-blue-500 rounded focus:outline-none transition-all ${
                                validationErrors[item._id]?.purchasingPrice ? 'border-red-500 bg-red-50 text-red-700' : 'border-transparent text-gray-800'
                              }`}
                            />
                          </td>
                        )}

                        {isAdmin && (
                          <td className="p-1">
                            <input
                              id={`bulk-cell-${globalIdx}-sellingPrice`}
                              type="number"
                              step="0.01"
                              value={item.sellingPrice}
                              onKeyDown={(e) => handleKeyDown(e, globalIdx, 'sellingPrice')}
                              onChange={(e) => handleCellChange(item._id, 'sellingPrice', e.target.value)}
                              className={`w-full h-8 px-2 text-right border bg-transparent focus:bg-white focus:ring-2 focus:ring-blue-500 rounded focus:outline-none transition-all ${
                                validationErrors[item._id]?.sellingPrice ? 'border-red-500 bg-red-50 text-red-700' : 'border-transparent text-gray-800'
                              }`}
                            />
                          </td>
                        )}

                        <td className="p-1">
                          <select
                            id={`bulk-cell-${globalIdx}-supplier`}
                            value={item.supplier}
                            onKeyDown={(e) => handleKeyDown(e, globalIdx, 'supplier')}
                            onChange={(e) => handleCellChange(item._id, 'supplier', e.target.value)}
                            className="w-full h-8 px-2 border-0 bg-transparent focus:bg-white focus:ring-2 focus:ring-blue-500 rounded focus:outline-none transition-all cursor-pointer"
                          >
                            <option value="">Select Supplier</option>
                            {suppliers.map((s) => (
                              <option key={s._id} value={s._id}>{s.name}</option>
                            ))}
                          </select>
                        </td>

                        <td className="p-2 text-center">
                          {isRowInvalid ? (
                            <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-red-100 text-red-800 border border-red-200">
                              Invalid
                            </span>
                          ) : item.isNew ? (
                            <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-blue-100 text-blue-800 border border-blue-200">
                              New
                            </span>
                          ) : isRowDirty ? (
                            <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-blue-100 text-blue-800 border border-blue-200">
                              Modified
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
            Showing items {(page - 1) * PAGE_SIZE + 1} to {Math.min(page * PAGE_SIZE, filteredItems.length)} of {filteredItems.length}
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={page <= 1}
              onClick={() => setPage((p) => p - 1)}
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
              onClick={() => setPage((p) => p + 1)}
            >
              Next
            </Button>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {showDeleteModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-65 backdrop-blur-sm">
          <div className="bg-white dark:bg-gray-800 rounded-xl shadow-2xl border border-gray-200 p-6 max-w-md w-full mx-4">
            <div className="flex items-center gap-3 text-red-600 mb-4">
              <Trash2 className="h-7 w-7" />
              <h3 className="text-xl font-bold">Delete Stock-In Line Item</h3>
            </div>
            <p className="text-gray-600 dark:text-gray-300 mb-6 text-sm">
              Are you sure you want to mark this line item for deletion? Changes apply when you click Save All Changes.
            </p>
            <div className="flex items-center justify-end gap-2 border-t pt-4">
              <Button variant="outline" onClick={() => setShowDeleteModal(false)}>Cancel</Button>
              <Button variant="destructive" onClick={confirmDelete} className="text-white bg-red-600 hover:bg-red-700 font-bold">
                Delete
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Unsaved Changes Blocker Modal */}
      {showBlockerModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-65 backdrop-blur-sm">
          <div className="bg-white dark:bg-gray-800 rounded-xl shadow-2xl border border-gray-200 p-6 max-w-md w-full mx-4">
            <div className="flex items-center gap-3 text-amber-600 mb-4">
              <ShieldAlert className="h-7 w-7" />
              <h3 className="text-xl font-bold">Unsaved Changes!</h3>
            </div>
            <p className="text-gray-600 dark:text-gray-300 mb-6 text-sm">
              You have {Object.keys(dirtyRows).length} modified row(s). Do you want to save before leaving?
            </p>
            <div className="flex flex-col sm:flex-row items-stretch sm:justify-end gap-2 border-t pt-4">
              <Button variant="outline" onClick={() => { setShowBlockerModal(false); setNextPath(null); }}>
                Cancel (Stay)
              </Button>
              <Button variant="destructive" onClick={() => handleBlockerChoice('discard')} className="text-white bg-red-600 hover:bg-red-700">
                Discard Edits
              </Button>
              <Button onClick={() => handleBlockerChoice('save')} className="bg-emerald-600 hover:bg-emerald-700 text-white font-bold">
                Save & Leave
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default BulkStockInExcelEditor;
