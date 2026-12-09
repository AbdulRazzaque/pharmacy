import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import axios from 'axios';
import { getToken, getUserInfo } from '../../utils/auth';
import { FileText, ArrowDownToLine, ArrowUpFromLine, Calendar, PieChart, Calculator } from 'lucide-react';
import moment from 'moment';
import * as XLSX from 'xlsx';
import { saveAs } from '../../utils/fileDownload';
import { jsPDF } from 'jspdf';
import { applyPlugin } from 'jspdf-autotable';
import StockInReport from './StockInReport';
import StockOutReport from './StockOutReport';
import MonthlyReport from './MonthlyReport';
import SummaryReport from './SummaryReport';
import StockAdjustmentHistoryReport from './StockAdjustmentHistoryReport';
import AveragePriceReport from './AveragePriceReport';
import { PageHeader } from '../../components/ui/page-header';
import { Badge } from '../../components/ui/badge';
import './Reports.css';

applyPlugin(jsPDF);

const TAB_STOCK_IN = 'stockin';
const TAB_STOCK_OUT = 'stockout';
const TAB_MONTHLY = 'monthly';
const TAB_SUMMARY = 'summary';
const TAB_STOCK_ADJUSTMENT_HISTORY = 'stock-adjustment-history';
const TAB_AVERAGE_PRICE = 'average-price';

const CHART_BAR = 'bar';
const CHART_LINE = 'line';

const getDatePresets = () => {
  const today = moment().format('YYYY-MM-DD');
  const yesterday = moment().subtract(1, 'days').format('YYYY-MM-DD');
  const startOfWeek = moment().startOf('week').format('YYYY-MM-DD');
  const startOfMonth = moment().startOf('month').format('YYYY-MM-DD');
  return [
    { label: 'Today', start: today, end: today },
    { label: 'Yesterday', start: yesterday, end: yesterday },
    { label: 'This Week', start: startOfWeek, end: today },
    { label: 'This Month', start: startOfMonth, end: today },
  ];
};

const isUserRole = () => (getUserInfo()?.role || '').toLowerCase() === 'user';

const formatMonthlyItemName = (item) => {
  if (!item) return '';
  const name = (item.productName || item.productId?.name || '').trim();
  const company = (item.companyName || item.productId?.companyName || '').trim();
  const unit = (item.unit || item.size || item.productId?.unit || '').trim();
  const parts = [name, unit ? `(${unit})` : '', company].filter(Boolean);
  return parts.length > 0 ? parts.join(' - ') : (name || '');
};

const Reports = () => {
  const [searchParams] = useSearchParams();
  const [activeTab, setActiveTab] = useState(TAB_STOCK_IN);
  const isAdmin = useMemo(
    () => (getUserInfo()?.role || '').toLowerCase() === 'admin',
    []
  );
  const [alert, setAlert] = useState({ show: false, message: '', type: '' });
  const [loading, setLoading] = useState(false);

  const [suppliers, setSuppliers] = useState([]);
  const [locations, setLocations] = useState([]);
  const [products, setProducts] = useState([]);

  const [stockInData, setStockInData] = useState([]);
  const [stockInFilters, setStockInFilters] = useState({ startDate: '', endDate: '', supplierId: '', docNo: '', productIds: [] });
  const [stockInChartType, setStockInChartType] = useState(CHART_BAR);
  const [stockInSearch, setStockInSearch] = useState('');
  const [stockInPage, setStockInPage] = useState(1);
  const [stockInPageSize, setStockInPageSize] = useState(25);
  const [stockInProductSearch, setStockInProductSearch] = useState('');

  const [stockOutData, setStockOutData] = useState([]);
  const [stockOutFilters, setStockOutFilters] = useState({ startDate: '', endDate: '', locationId: '', doctorName: '', productIds: [], docNo: '' });
  const [stockOutChartType, setStockOutChartType] = useState(CHART_LINE);
  const [stockOutSearch, setStockOutSearch] = useState('');
  const [stockOutPage, setStockOutPage] = useState(1);
  const [stockOutPageSize, setStockOutPageSize] = useState(25);
  const [stockOutProductSearch, setStockOutProductSearch] = useState('');

  const [monthlyData, setMonthlyData] = useState([]);
  const [monthlyLocationIds, setMonthlyLocationIds] = useState([]);
  const [monthlyTrainer, setMonthlyTrainer] = useState('');
  const [monthlyDoctor, setMonthlyDoctor] = useState('');
  const [monthlyMonth, setMonthlyMonth] = useState(moment().month() + 1);
  const [monthlyYear, setMonthlyYear] = useState(moment().year());
  const [monthlyHasFetched, setMonthlyHasFetched] = useState(false);
  const [monthlySearch, setMonthlySearch] = useState('');
  const [monthlyPage, setMonthlyPage] = useState(1);
  const [monthlyPageSize, setMonthlyPageSize] = useState(25);

  const trainerOptions = useMemo(() => {
    const list = [];
    const seen = new Set();
    locations.forEach((loc) => {
      const name = (loc.trainerName || '').trim();
      if (name && !seen.has(name.toLowerCase())) {
        seen.add(name.toLowerCase());
        list.push({ _id: loc._id, name: name });
      }
    });
    return list.sort((a, b) => a.name.localeCompare(b.name));
  }, [locations]);

  const [summaryData, setSummaryData] = useState([]);
  const [summaryFilters, setSummaryFilters] = useState({ startDate: '', endDate: '', locationId: [] });
  const [summaryHasFetched, setSummaryHasFetched] = useState(false);
  const monthlyFetchRef = useRef(0);
  const summaryFetchRef = useRef(0);
  const [stockAdjustmentHistoryData, setStockAdjustmentHistoryData] = useState([]);
  const [stockAdjustmentHistoryFilters, setStockAdjustmentHistoryFilters] = useState({ date: '', docNo: '', productId: [] });
  const [stockAdjustmentHistoryPage, setStockAdjustmentHistoryPage] = useState(1);
  const [stockAdjustmentHistoryPageSize, setStockAdjustmentHistoryPageSize] = useState(25);

  const [averagePriceData, setAveragePriceData] = useState([]);

  const accessToken = getToken();
  const datePresets = getDatePresets();
  const yearOptions = useMemo(() => {
    const current = moment().year();
    return Array.from({ length: 11 }, (_, i) => current - 5 + i);
  }, []);

  useEffect(() => {
    const tabParam = searchParams.get('tab');
    if (tabParam === TAB_AVERAGE_PRICE) {
      setActiveTab(TAB_AVERAGE_PRICE);
    } else if (tabParam === TAB_STOCK_IN) {
      setActiveTab(TAB_STOCK_IN);
    } else if (tabParam === TAB_STOCK_OUT) {
      setActiveTab(TAB_STOCK_OUT);
    } else if (tabParam === TAB_MONTHLY) {
      setActiveTab(TAB_MONTHLY);
    } else if (tabParam === TAB_SUMMARY) {
      setActiveTab(TAB_SUMMARY);
    } else if (tabParam === TAB_STOCK_ADJUSTMENT_HISTORY && !isUserRole()) {
      setActiveTab(TAB_STOCK_ADJUSTMENT_HISTORY);
    }
  }, [searchParams]);

  useEffect(() => {
    if (isUserRole() && activeTab === TAB_STOCK_ADJUSTMENT_HISTORY) {
      setActiveTab(TAB_STOCK_IN);
    }
  }, [activeTab]);

  useEffect(() => {
    axios.get(`${process.env.REACT_APP_DEVELOPMENT}/api/supplier/getAllSuppliers`, { headers: { token: accessToken } })
      .then((res) => setSuppliers(res.data.result || []))
      .catch((err) => console.error(err));
    axios.get(`${process.env.REACT_APP_DEVELOPMENT}/api/location/getAllLocations`, { headers: { token: accessToken } })
      .then((res) => setLocations(res.data.result || []))
      .catch((err) => console.error(err));
    axios.get(`${process.env.REACT_APP_DEVELOPMENT}/api/product/getAllProducts`, { headers: { token: accessToken } })
      .then((res) => setProducts(res.data.result || []))
      .catch((err) => console.error(err));
  }, [accessToken]);

  const showAlert = (message, type) => {
    setAlert({ show: true, message, type });
    setTimeout(() => setAlert({ show: false, message: '', type: '' }), 3000);
  };

  const applyDatePreset = (preset, tab) => {
    if (tab === TAB_STOCK_IN) {
      setStockInFilters((f) => ({ ...f, startDate: preset.start, endDate: preset.end }));
    } else {
      setStockOutFilters((f) => ({ ...f, startDate: preset.start, endDate: preset.end }));
    }
  };

  const clearStockInFilters = () => {
    setStockInFilters({ startDate: '', endDate: '', supplierId: '', docNo: '', productIds: [] });
    setStockInSearch('');
    setStockInPage(1);
  };

  const clearStockOutFilters = () => {
    setStockOutFilters({ startDate: '', endDate: '', locationId: '', doctorName: '', productIds: [], docNo: '' });
    setStockOutSearch('');
    setStockOutPage(1);
  };

  const clearMonthlyFilters = () => {
    setMonthlyLocationIds([]);
    setMonthlyTrainer('');
    setMonthlyDoctor('');
    setMonthlyMonth(moment().month() + 1);
    setMonthlyYear(moment().year());
    setMonthlyData([]);
    setMonthlyHasFetched(false);
    setMonthlySearch('');
    setMonthlyPage(1);
  };

  const clearSummaryFilters = () => {
    setSummaryFilters({ startDate: '', endDate: '', locationId: [] });
    setSummaryData([]);
    setSummaryHasFetched(false);
  };

  const applyMonthlyReport = () => {
    if (!monthlyMonth || !monthlyYear) {
      showAlert('Please select month and year', 'error');
      return;
    }
    fetchMonthlyReport();
  };

  const applySummaryReport = () => {
    const hasLocation = summaryFilters.locationId && summaryFilters.locationId.length > 0;
    if (!summaryFilters.startDate || !summaryFilters.endDate || !hasLocation) {
      showAlert('Please select from date, to date, and location(s)', 'error');
      return;
    }
    fetchSummaryReport();
  };

  const toggleStockInProduct = (productId) => {
    setStockInFilters((f) => {
      const ids = f.productIds || [];
      const has = ids.includes(productId);
      return { ...f, productIds: has ? ids.filter((id) => id !== productId) : [...ids, productId] };
    });
  };

  const toggleStockOutProduct = (productId) => {
    setStockOutFilters((f) => {
      const ids = f.productIds || [];
      const has = ids.includes(productId);
      return { ...f, productIds: has ? ids.filter((id) => id !== productId) : [...ids, productId] };
    });
  };

  const getProductName = (p) => {
    if (!p) return '';
    const name = p.name || p.productName || '';
    if (p.companyName || p.unit) {
      return `${name} | ${p.companyName || 'N/A'} | ${p.unit || 'N/A'}`;
    }
    return name || p._id || '';
  };

  const stockInProductsFiltered = useMemo(() => {
    const q = (stockInProductSearch || '').trim().toLowerCase();
    if (!q) return products;
    return products.filter((p) => getProductName(p).toLowerCase().includes(q));
  }, [products, stockInProductSearch]);

  const stockOutProductsFiltered = useMemo(() => {
    const q = (stockOutProductSearch || '').trim().toLowerCase();
    if (!q) return products;
    return products.filter((p) => getProductName(p).toLowerCase().includes(q));
  }, [products, stockOutProductSearch]);

  const fetchStockInReport = () => {
    setLoading(true);
    axios.post(`${process.env.REACT_APP_DEVELOPMENT}/api/report/getStockInReport`, {
      startDate: stockInFilters.startDate || undefined,
      endDate: stockInFilters.endDate || undefined,
      supplierId: stockInFilters.supplierId || undefined,
      docNo: stockInFilters.docNo || undefined,
      productIds: (stockInFilters.productIds && stockInFilters.productIds.length > 0) ? stockInFilters.productIds : undefined,
    }, { headers: { token: accessToken } })
      .then((res) => {
        setStockInData(res.data.result || []);
        setStockInPage(1);
        setLoading(false);
        showAlert('Stock-In report loaded', 'success');
      })
      .catch((err) => {
        showAlert(err.response?.data?.result || 'Failed to load report', 'error');
        setLoading(false);
      });
  };

  const fetchStockOutReport = () => {
    setLoading(true);
    axios.post(`${process.env.REACT_APP_DEVELOPMENT}/api/report/getStockOutReport`, {
      startDate: stockOutFilters.startDate || undefined,
      endDate: stockOutFilters.endDate || undefined,
      locationId: stockOutFilters.locationId || undefined,
      doctorName: stockOutFilters.doctorName || undefined,
      productIds: (stockOutFilters.productIds && stockOutFilters.productIds.length > 0) ? stockOutFilters.productIds : undefined,
      docNo: stockOutFilters.docNo || undefined,
    }, { headers: { token: accessToken } })
      .then((res) => {
        setStockOutData(res.data.result || []);
        setStockOutPage(1);
        setLoading(false);
        showAlert('Stock-Out report loaded', 'success');
      })
      .catch((err) => {
        showAlert(err.response?.data?.result || 'Failed to load report', 'error');
        setLoading(false);
      });
  };

  const fetchMonthlyReport = () => {
    const fetchId = ++monthlyFetchRef.current;
    setLoading(true);
    axios.post(`${process.env.REACT_APP_DEVELOPMENT}/api/report/getMonthlyIssuedReport`, {
      month: parseInt(monthlyMonth, 10),
      year: parseInt(monthlyYear, 10),
      locationId: monthlyLocationIds && monthlyLocationIds.length > 0 ? monthlyLocationIds : undefined,
      trainerName: monthlyTrainer || undefined,
      trainerId: monthlyTrainer || undefined,
      doctorName: monthlyDoctor || undefined,
    }, { headers: { token: accessToken } })
      .then((res) => {
        if (fetchId !== monthlyFetchRef.current) return;
        const rawList = res.data.result || [];
        const mappedList = rawList.map((row) => {
          const locIdStr = String(row.locationId || row.location?._id || '');
          const matchedLoc = locations.find((l) => String(l._id) === locIdStr) || null;
          const locName = row.locationName || row.location?.name || matchedLoc?.name || '-';
          const docName = row.doctorName || row.location?.doctorName || matchedLoc?.doctorName || '';
          const trainName = row.trainerName || row.location?.trainerName || matchedLoc?.trainerName || '';

          return {
            ...row,
            locationName: locName,
            doctorName: docName,
            trainerName: trainName
          };
        });

        setMonthlyData(mappedList);
        setMonthlyPage(1);
        setMonthlyHasFetched(true);
        setLoading(false);
        showAlert('Monthly report loaded', 'success');
      })
      .catch((err) => {
        if (fetchId !== monthlyFetchRef.current) return;
        showAlert(err.response?.data?.result || 'Failed to load monthly report', 'error');
        setMonthlyData([]);
        setMonthlyHasFetched(true);
        setLoading(false);
      });
  };

  const fetchSummaryReport = () => {
    const fetchId = ++summaryFetchRef.current;
    setLoading(true);
    axios.post(`${process.env.REACT_APP_DEVELOPMENT}/api/report/getSummaryReport`, {
      startDate: summaryFilters.startDate,
      endDate: summaryFilters.endDate,
      locationId: summaryFilters.locationId,
    }, { headers: { token: accessToken } })
      .then((res) => {
        if (fetchId !== summaryFetchRef.current) return;
        setSummaryData(res.data.result || []);
        setSummaryHasFetched(true);
        setLoading(false);
        showAlert('Summary report loaded', 'success');
      })
      .catch((err) => {
        if (fetchId !== summaryFetchRef.current) return;
        showAlert(err.response?.data?.result || 'Failed to load summary report', 'error');
        setSummaryData([]);
        setSummaryHasFetched(true);
        setLoading(false);
      });
  };

  const fetchStockAdjustmentHistory = () => {
    setLoading(true);
    axios.post(`${process.env.REACT_APP_DEVELOPMENT}/api/report/getStockAdjustmentHistory`, {
      date: stockAdjustmentHistoryFilters.date || undefined,
      docNo: stockAdjustmentHistoryFilters.docNo || undefined,
      productId: (stockAdjustmentHistoryFilters.productId && stockAdjustmentHistoryFilters.productId.length > 0) ? stockAdjustmentHistoryFilters.productId : undefined,
    }, { headers: { token: accessToken } })
      .then((res) => {
        setStockAdjustmentHistoryData(res.data.result || []);
        setStockAdjustmentHistoryPage(1);
        setLoading(false);
        showAlert('Stock Adjustment History loaded', 'success');
      })
      .catch((err) => {
        showAlert(err.response?.data?.result || 'Failed to load stock adjustment history', 'error');
        setLoading(false);
      });
  };

  const fetchAveragePriceReport = () => {
    setLoading(true);
    axios.post(`${process.env.REACT_APP_DEVELOPMENT}/api/report/getAveragePriceReport`, {}, { headers: { token: accessToken } })
      .then((res) => {
        setAveragePriceData(res.data.result || []);
        setLoading(false);
      })
      .catch((err) => {
        console.error('Error fetching average price report:', err);
        showAlert('Failed to load average price report', 'error');
        setLoading(false);
      });
  };

  useEffect(() => {
    if (activeTab === TAB_AVERAGE_PRICE) {
      fetchAveragePriceReport();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab]);

  const stockInKpis = useMemo(() => {
    const totalQty = stockInData.reduce((s, r) => s + (r.quantity ?? 0), 0);
    const totalVal = stockInData.reduce((s, r) => s + (r.quantity ?? 0) * (r.purchasingPrice ?? 0), 0);
    return { count: stockInData.length, totalQty, totalVal };
  }, [stockInData]);

  const stockOutKpis = useMemo(() => {
    const totalQty = stockOutData.reduce((s, r) => s + (r.quantity ?? 0), 0);
    const totalVal = stockOutData.reduce((s, r) => s + (r.quantity ?? 0) * (r.sellingPrice ?? 0), 0);
    return { count: stockOutData.length, totalQty, totalVal };
  }, [stockOutData]);

  const monthlyKpis = useMemo(() => {
    const totalQty = monthlyData.reduce((s, r) => s + (r.quantity ?? 0), 0);
    const totalDiscount = monthlyData.reduce((s, r) => {
      const qty = r.quantity ?? 0;
      const rate = r.rate ?? r.sellingPrice ?? 0;
      const gross = Math.round(qty * rate * 100) / 100;
      const discPct = Number(r.discountPercentage ?? r.discountPercent ?? 0);
      const discAmt = Number(
        r.discountAmount !== undefined && r.discountAmount !== null && (discPct === 0 || r.discountAmount > 0)
          ? r.discountAmount
          : (gross * discPct / 100)
      );
      return s + discAmt;
    }, 0);
    const totalNet = monthlyData.reduce((s, r) => {
      const qty = r.quantity ?? 0;
      const rate = r.rate ?? r.sellingPrice ?? 0;
      const gross = Math.round(qty * rate * 100) / 100;
      const discPct = Number(r.discountPercentage ?? r.discountPercent ?? 0);
      const discAmt = Number(
        r.discountAmount !== undefined && r.discountAmount !== null && (discPct === 0 || r.discountAmount > 0)
          ? r.discountAmount
          : (gross * discPct / 100)
      );
      return s + Math.round((gross - discAmt) * 100) / 100;
    }, 0);
    const roundedDiscount = Math.round(totalDiscount * 100) / 100;
    const roundedNet = Math.round(totalNet * 100) / 100;
    return {
      count: monthlyData.length,
      totalQty,
      totalDiscount: roundedDiscount,
      totalNet: roundedNet,
      totalVal: roundedNet
    };
  }, [monthlyData]);

  const orderedReportData = useMemo(() => {
    if (!summaryHasFetched) return [];

    const getEntityId = (item) => {
      if (!item) return '';
      if (typeof item === 'string') return item;
      if (item._id) return String(item._id);
      if (item.locationId) {
        if (typeof item.locationId === 'object' && item.locationId._id) {
          return String(item.locationId._id);
        }
        return String(item.locationId);
      }
      return String(item);
    };

    // Index rows by unique location ID from summaryData
    const rowMap = new Map();
    (summaryData || []).forEach((row) => {
      const id = getEntityId(row);
      if (id) {
        rowMap.set(id, row);
      }
    });

    const selectedSet = new Set(
      (summaryFilters.locationId && summaryFilters.locationId.length > 0)
        ? summaryFilters.locationId.map((id) => getEntityId(id))
        : locations.map((loc) => getEntityId(loc))
    );

    const ordered = [];
    const seen = new Set();

    // The Location Filter order (from `locations`) is the SINGLE SOURCE OF TRUTH
    (locations || []).forEach((loc) => {
      const strId = getEntityId(loc);
      if (strId && selectedSet.has(strId) && !seen.has(strId)) {
        seen.add(strId);
        const row = rowMap.get(strId);
        const hasRecords = Boolean(row && ((row.totalQuantity ?? 0) > 0 || (row.grandTotal ?? 0) > 0));

        ordered.push({
          locationId: strId,
          locationName: loc.name || row?.locationName || 'Unknown Location',
          doctorName: loc.doctorName || row?.doctorName || '',
          trainerName: loc.trainerName || row?.trainerName || '',
          hasRecords,
          totalQuantity: hasRecords ? (row.totalQuantity ?? 0) : '-',
          grandTotal: hasRecords ? (row.grandTotal ?? 0) : '-',
          numericQuantity: hasRecords ? (row.totalQuantity ?? 0) : 0,
          numericGrandTotal: hasRecords ? (row.grandTotal ?? 0) : 0,
        });
      }
    });

    // In case there are any selected IDs or summaryData rows not in locations
    selectedSet.forEach((strId) => {
      if (strId && !seen.has(strId)) {
        seen.add(strId);
        const row = rowMap.get(strId);
        const hasRecords = Boolean(row && ((row.totalQuantity ?? 0) > 0 || (row.grandTotal ?? 0) > 0));
        ordered.push({
          locationId: strId,
          locationName: row?.locationName || 'Unknown Location',
          doctorName: row?.doctorName || '',
          trainerName: row?.trainerName || '',
          hasRecords,
          totalQuantity: hasRecords ? (row.totalQuantity ?? 0) : '-',
          grandTotal: hasRecords ? (row.grandTotal ?? 0) : '-',
          numericQuantity: hasRecords ? (row.totalQuantity ?? 0) : 0,
          numericGrandTotal: hasRecords ? (row.grandTotal ?? 0) : 0,
        });
      }
    });

    return ordered;
  }, [summaryData, summaryFilters.locationId, locations, summaryHasFetched]);

  const summaryGrandTotal = useMemo(
    () => orderedReportData.reduce((s, r) => s + r.numericGrandTotal, 0),
    [orderedReportData]
  );


  const submittedByName = useMemo(() => {
    const userInfo = getUserInfo();
    const dynamicName = userInfo?.fullName || userInfo?.name || (userInfo?.userName && !['admin', 'user'].includes(userInfo.userName.toLowerCase()) ? userInfo.userName : null);
    return dynamicName || 'Dr. Ashraf Elsharbasy';
  }, []);

  const summaryReportTitle = useMemo(() => {
    const selectedLocationNames = (summaryFilters.locationId && summaryFilters.locationId.length === locations.length)
      ? 'All'
      : orderedReportData
        .map(loc => loc.locationName)
        .filter(Boolean)
        .join(', ');
    const startDateStr = summaryFilters.startDate ? moment(summaryFilters.startDate).format('D MMMM YYYY') : '';
    const endDateStr = summaryFilters.endDate ? moment(summaryFilters.endDate).format('D MMMM YYYY') : '';
    if (startDateStr && endDateStr) {
      return `Final Report of medicine consumed at ${selectedLocationNames} from ${startDateStr} to ${endDateStr}`;
    }
    return `Final Report of medicine consumed at ${selectedLocationNames || 'Selected Locations'}`;
  }, [summaryFilters.locationId, summaryFilters.startDate, summaryFilters.endDate, locations.length, orderedReportData]);

  const filterRows = (rows, search, getSearchStr) => {
    if (!search.trim()) return rows;
    const q = search.trim().toLowerCase();
    return rows.filter((r) => getSearchStr(r).toLowerCase().includes(q));
  };

  const stockInFiltered = useMemo(() => {
    return filterRows(stockInData, stockInSearch, (r) =>
      [r.docNo, r.name, r.productId?.name, r.supplier?.name].filter(Boolean).join(' ')
    );
  }, [stockInData, stockInSearch]);

  const stockOutFiltered = useMemo(() => {
    return filterRows(stockOutData, stockOutSearch, (r) =>
      [r.docNo, r.productId?.name, r.location?.name, r.location?.doctorName].filter(Boolean).join(' ')
    );
  }, [stockOutData, stockOutSearch]);

  const monthlyFiltered = useMemo(() => {
    return filterRows(monthlyData, monthlySearch, (r) =>
      [
        r.productName,
        r.companyName,
        r.size,
        r.unit,
        r.locationName,
        r.doctorName,
        r.trainerName,
        r.docNo ? String(r.docNo) : '',
        r.date ? moment(r.date).format('M/D/YYYY') : '',
        r.date ? moment(r.date).format('DD/MM/YYYY') : '',
        r.discountPercentage !== undefined ? `${r.discountPercentage}%` : '',
        r.discountPercent !== undefined ? `${r.discountPercent}%` : '',
        r.discountAmount !== undefined ? String(r.discountAmount) : '',
        r.grossAmount !== undefined ? String(r.grossAmount) : '',
        r.netTotal !== undefined ? String(r.netTotal) : ''
      ].filter(Boolean).join(' ')
    );
  }, [monthlyData, monthlySearch]);

  const stockAdjustmentHistoryFiltered = useMemo(() => stockAdjustmentHistoryData, [stockAdjustmentHistoryData]);

  const paginate = (arr, page, pageSize) => {
    const start = (page - 1) * pageSize;
    return arr.slice(start, start + pageSize);
  };

  const stockInPaginated = useMemo(() => paginate(stockInFiltered, stockInPage, stockInPageSize), [stockInFiltered, stockInPage, stockInPageSize]);
  const stockOutPaginated = useMemo(() => paginate(stockOutFiltered, stockOutPage, stockOutPageSize), [stockOutFiltered, stockOutPage, stockOutPageSize]);
  const monthlyPaginated = useMemo(() => paginate(monthlyFiltered, monthlyPage, monthlyPageSize), [monthlyFiltered, monthlyPage, monthlyPageSize]);
  const stockAdjustmentHistoryPaginated = useMemo(
    () => paginate(stockAdjustmentHistoryFiltered, stockAdjustmentHistoryPage, stockAdjustmentHistoryPageSize),
    [stockAdjustmentHistoryFiltered, stockAdjustmentHistoryPage, stockAdjustmentHistoryPageSize]
  );

  const stockInChartData = useMemo(() => {
    const byDate = {};
    stockInData.forEach((row) => {
      const d = row.createdAt ? moment(row.createdAt).format('MM/DD') : '';
      if (!byDate[d]) byDate[d] = { date: d, quantity: 0 };
      byDate[d].quantity += row.quantity ?? 0;
    });
    return Object.values(byDate).sort((a, b) => a.date.localeCompare(b.date)).slice(-14);
  }, [stockInData]);

  const stockOutChartData = useMemo(() => {
    const byDate = {};
    stockOutData.forEach((row) => {
      const d = row.date ? moment(row.date).format('MM/DD') : (row.createdAt ? moment(row.createdAt).format('MM/DD') : '');
      if (!byDate[d]) byDate[d] = { date: d, quantity: 0 };
      byDate[d].quantity += row.quantity ?? 0;
    });
    return Object.values(byDate).sort((a, b) => a.date.localeCompare(b.date)).slice(-14);
  }, [stockOutData]);

  const exportStockInExcel = () => {
    if (stockInData.length === 0) { showAlert('No data to export', 'error'); return; }
    const rows = stockInData.map((row, i) => {
      const dataRow = {
        'No': i + 1, 'Date': row.createdAt ? moment(row.createdAt).format('DD/MM/YYYY') : '', 'Doc No': row.docNo ?? '',
        'Product': row.name || row.productId?.name || '', 'Supplier': row.supplier?.name || '', 'Quantity': row.quantity ?? 0,
        'Unit': row.unit || row.productId?.unit || '',
      };
      if (isAdmin) {
        dataRow['Unit Price'] = (row.purchasingPrice ?? 0).toFixed(2);
        dataRow['Total'] = ((row.quantity ?? 0) * (row.purchasingPrice ?? 0)).toFixed(2);
      }
      return dataRow;
    });
    const ws = XLSX.utils.json_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Stock-In Report');
    saveAs(new Blob([XLSX.write(wb, { bookType: 'xlsx', type: 'array' })], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `stock-in-report-${moment().format('YYYY-MM-DD')}.xlsx`);
    showAlert('Excel exported', 'success');
  };

  const exportStockInPdf = () => {
    if (stockInData.length === 0) { showAlert('No data to export', 'error'); return; }
    const doc = new jsPDF({ orientation: 'landscape' });
    doc.setFontSize(14);
    doc.text('Stock-In Report', 14, 15);
    const tableData = stockInData.map((row, i) => {
      const dataRow = [
        i + 1, row.createdAt ? moment(row.createdAt).format('DD/MM/YYYY') : '', row.docNo ?? '',
        row.name || row.productId?.name || '', row.supplier?.name || '', row.quantity ?? 0,
      ];
      if (isAdmin) {
        dataRow.push((row.purchasingPrice ?? 0).toFixed(2));
        dataRow.push(((row.quantity ?? 0) * (row.purchasingPrice ?? 0)).toFixed(2));
      }
      return dataRow;
    });
    const headers = [['No', 'Date', 'Doc No', 'Product', 'Supplier', 'Qty']];
    if (isAdmin) {
      headers[0].push('Price');
      headers[0].push('Total');
    }
    doc.autoTable({ head: headers, body: tableData, startY: 22, styles: { fontSize: 8 } });
    doc.save(`stock-in-report-${moment().format('YYYY-MM-DD')}.pdf`);
    showAlert('PDF exported', 'success');
  };

  const exportStockOutExcel = () => {
    if (stockOutData.length === 0) { showAlert('No data to export', 'error'); return; }
    const exportData = [...stockOutData].reverse();
    const rows = exportData.map((row, i) => {
      const dataRow = {
        'No': i + 1, 'Date': row.date ? moment(row.date).format('DD/MM/YYYY') : '', 'Doc No': row.docNo ?? '',
        'Product': row.productId?.name || '', 'Location': row.location?.name || '', 'Doctor': row.location?.doctorName || '',
        'Quantity': row.quantity ?? 0,
      };
      if (isAdmin) {
        dataRow['Unit Price'] = (row.sellingPrice ?? 0).toFixed(2);
        dataRow['Total'] = ((row.quantity ?? 0) * (row.sellingPrice ?? 0)).toFixed(2);
      }
      return dataRow;
    });
    const ws = XLSX.utils.json_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Stock-Out Report');
    saveAs(new Blob([XLSX.write(wb, { bookType: 'xlsx', type: 'array' })], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `stock-out-report-${moment().format('YYYY-MM-DD')}.xlsx`);
    showAlert('Excel exported', 'success');
  };

  const exportStockOutPdf = () => {
    if (stockOutData.length === 0) { showAlert('No data to export', 'error'); return; }
    const exportData = [...stockOutData].reverse();
    const doc = new jsPDF({ orientation: 'landscape' });
    doc.setFontSize(14);
    doc.text('Stock-Out Report', 14, 15);
    const tableData = exportData.map((row, i) => {
      const dataRow = [
        i + 1, row.date ? moment(row.date).format('DD/MM/YYYY') : '', row.docNo ?? '', row.productId?.name || '',
        row.location?.name || '', row.location?.doctorName || '', row.quantity ?? 0,
      ];
      if (isAdmin) {
        dataRow.push(((row.quantity ?? 0) * (row.sellingPrice ?? 0)).toFixed(2));
      }
      return dataRow;
    });
    const headers = [['No', 'Date', 'Doc No', 'Product', 'Location', 'Doctor', 'Qty']];
    if (isAdmin) {
      headers[0].push('Total');
    }
    doc.autoTable({ head: headers, body: tableData, startY: 22, styles: { fontSize: 8 } });
    doc.save(`stock-out-report-${moment().format('YYYY-MM-DD')}.pdf`);
    showAlert('PDF exported', 'success');
  };

  const exportAveragePriceExcel = (dataToExport) => {
    const list = dataToExport && dataToExport.length > 0 ? dataToExport : averagePriceData;
    if (list.length === 0) {
      showAlert('No data to export', 'error');
      return;
    }
    const rows = list.map((row, i) => ({
      '#': i + 1,
      'Product Name': row.productName || '',
      'Company Name': row.companyName || '',
      'Unit': row.unit || '',
      'Stock-In Qty': row.stockInQuantity ?? 0,
      'Adjustment Qty In': row.adjustmentQuantity ?? 0,
      'Total Quantity': row.totalQuantity ?? 0,
      'Total Purchase Value': Number(row.exactTotalPurchaseValue ?? row.totalPurchaseValue ?? 0).toFixed(2),
      'Average Purchase Price': (row.averagePurchasePrice ?? row.exactAveragePrice ?? 0).toFixed(2),
    }));
    const ws = XLSX.utils.json_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Average Price Report');
    saveAs(
      new Blob([XLSX.write(wb, { bookType: 'xlsx', type: 'array' })], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }),
      `average-price-report-${moment().format('YYYY-MM-DD')}.xlsx`
    );
    showAlert('Excel exported', 'success');
  };

  const exportAveragePricePdf = (dataToExport) => {
    const list = dataToExport && dataToExport.length > 0 ? dataToExport : averagePriceData;
    if (list.length === 0) {
      showAlert('No data to export', 'error');
      return;
    }
    const doc = new jsPDF({ orientation: 'portrait' });
    doc.setFontSize(14);
    doc.text('Average Purchase Price Report', 14, 15);
    const tableData = list.map((row, i) => [
      i + 1,
      row.productName || '',
      row.companyName || '',
      row.totalQuantity ?? 0,
      `$${Number(row.exactTotalPurchaseValue ?? row.totalPurchaseValue ?? 0).toFixed(2)}`,
      `$${(row.averagePurchasePrice ?? row.exactAveragePrice ?? 0).toFixed(2)}`,
    ]);
    doc.autoTable({
      head: [['#', 'Product Name', 'Company', 'Total Qty', 'Total Value', 'Avg Purchase Price']],
      body: tableData,
      startY: 22,
      styles: { fontSize: 9 },
    });
    doc.save(`average-price-report-${moment().format('YYYY-MM-DD')}.pdf`);
    showAlert('PDF exported', 'success');
  };

  const exportMonthlyExcel = () => {
    if (monthlyData.length === 0) { showAlert('No data to export', 'error'); return; }

    const XLSXStyle = require('xlsx-js-style');
    const wb = XLSXStyle.utils.book_new();

    // Group monthlyData by location
    const groups = {};
    monthlyData.forEach((row) => {
      const locKey = row.locationId || 'default';
      if (!groups[locKey]) {
        groups[locKey] = [];
      }
      groups[locKey].push(row);
    });

    const monthName = moment().month(parseInt(monthlyMonth, 10) - 1).format('MMMM');
    const lastDay = moment(`${monthlyYear}-${monthlyMonth}`, 'YYYY-MM').daysInMonth();
    const dateRangeStr = `from 1 ${monthName} ${monthlyYear} to ${lastDay} ${monthName} ${monthlyYear}`;

    Object.keys(groups).forEach((locKey) => {
      const locItems = groups[locKey];
      // EXCEL: exclude any product with discount > 0%
      const filteredItems = locItems.filter((item) => {
        const qty = item.quantity ?? 0;
        const rate = item.rate ?? item.sellingPrice ?? 0;
        const gross = Math.round(qty * rate * 100) / 100;
        const discPct = Number(item.discountPercentage ?? item.discountPercent ?? 0);
        const discAmt = Number(
          item.discountAmount !== undefined && item.discountAmount !== null && (discPct === 0 || item.discountAmount > 0)
            ? item.discountAmount
            : (gross * discPct / 100)
        );
        return discPct <= 0 && discAmt <= 0;
      });

      const sample = locItems[0];
      const locName = sample.locationName || 'Monthly Report';
      const trainerName = sample.trainerName || '';
      // Clean sheet name: max 31 chars, no invalid chars like: \ / ? * [ ] :
      let sheetName = locName.replace(/[\\/?*[\]:]/g, '').substring(0, 31).trim();
      if (!sheetName) sheetName = 'Report';

      // If worksheet with this name already exists, append index
      let finalSheetName = sheetName;
      let sheetIdx = 1;
      while (wb.SheetNames.includes(finalSheetName)) {
        finalSheetName = `${sheetName.substring(0, 27)}_${sheetIdx++}`;
      }

      const ws = {};

      // Title Text
      const personInfo = (trainerName || '').toUpperCase();
      const titleText = `MEDICINE DELIVERED TO ${(locName || '').toUpperCase()} ${personInfo ? `( ${personInfo}) ` : ''}${dateRangeStr}`;

      // Styles
      const titleStyle = {
        font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: "000000" } },
        alignment: { horizontal: 'center', vertical: 'center' },
        fill: { fgColor: { rgb: "FFFF00" } }, // Yellow
        border: {
          top: { style: 'thin', color: { rgb: '000000' } },
          bottom: { style: 'thin', color: { rgb: '000000' } },
          left: { style: 'thin', color: { rgb: '000000' } },
          right: { style: 'thin', color: { rgb: '000000' } }
        }
      };

      const headerStyle = {
        font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: "000000" } },
        alignment: { horizontal: 'center', vertical: 'center' },
        fill: {
          patternType: 'solid',
          fgColor: { rgb: 'F2F2F2' }, // Very Light Gray
          bgColor: { rgb: 'FFFFFF' }
        },
        border: {
          top: { style: 'thin', color: { rgb: '000000' } },
          bottom: { style: 'thin', color: { rgb: '000000' } },
          left: { style: 'thin', color: { rgb: '000000' } },
          right: { style: 'thin', color: { rgb: '000000' } }
        }
      };

      const borderStyle = {
        top: { style: 'thin', color: { rgb: '000000' } },
        bottom: { style: 'thin', color: { rgb: '000000' } },
        left: { style: 'thin', color: { rgb: '000000' } },
        right: { style: 'thin', color: { rgb: '000000' } }
      };

      const cellCenter = {
        font: { name: 'Calibri', sz: 11, color: { rgb: "000000" } },
        alignment: { horizontal: 'center', vertical: 'center' },
        border: borderStyle
      };

      const cellLeft = {
        font: { name: 'Calibri', sz: 11, color: { rgb: "000000" } },
        alignment: { horizontal: 'left', vertical: 'center' },
        border: borderStyle
      };

      const cellRight = {
        font: { name: 'Calibri', sz: 11, color: { rgb: "000000" } },
        alignment: { horizontal: 'right', vertical: 'center' },
        border: borderStyle
      };

      const totalStyle = {
        fill: { fgColor: { rgb: "FFFF00" } }, // Yellow
        font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: "000000" } },
        alignment: { horizontal: 'right', vertical: 'center' },
        border: borderStyle
      };

      const footerLabelStyle = {
        font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: "000000" } },
        alignment: { horizontal: 'left', vertical: 'center' }
      };

      // Helper function to set cells
      const setCell = (cellRef, val, type, style) => {
        ws[cellRef] = { v: val, t: type, s: style };
      };

      // Merge Title across A1:E1 (5 columns: Date, Description, Qty, Unit Price, Net Total)
      setCell('A1', titleText, 's', titleStyle);
      ws['B1'] = { s: titleStyle };
      ws['C1'] = { s: titleStyle };
      ws['D1'] = { s: titleStyle };
      ws['E1'] = { s: titleStyle };

      // Headers (A2:E2) — 5 columns: Date | Description of Items | Qty | Unit Price | Net Total
      setCell('A2', 'Date', 's', headerStyle);
      setCell('B2', 'Description of Items', 's', headerStyle);
      setCell('C2', 'Qty', 's', headerStyle);
      setCell('D2', 'Unit Price', 's', headerStyle);
      setCell('E2', 'Net Total', 's', headerStyle);

      // Data Rows — only non-discounted items
      let curRow = 3;
      const exportLocItems = [...filteredItems].reverse();
      exportLocItems.forEach((item) => {
        const formattedDate = item.date ? moment(item.date).format('DD-MM-YYYY') : '';
        const descText = formatMonthlyItemName(item);
        const qty = item.quantity ?? 0;
        const rate = item.rate ?? item.sellingPrice ?? 0;
        const gross = Math.round(qty * rate * 100) / 100;
        const discPct = Number(item.discountPercentage ?? item.discountPercent ?? 0);
        const discAmt = Number(
          item.discountAmount !== undefined && item.discountAmount !== null && (discPct === 0 || item.discountAmount > 0)
            ? item.discountAmount
            : (gross * discPct / 100)
        );
        const net = Math.round((gross - discAmt) * 100) / 100;

        setCell(`A${curRow}`, formattedDate, 's', cellCenter);
        setCell(`B${curRow}`, descText, 's', cellLeft);
        setCell(`C${curRow}`, qty, 'n', cellCenter);
        setCell(`D${curRow}`, rate, 'n', cellRight);
        ws[`D${curRow}`].z = '#,##0.00';
        setCell(`E${curRow}`, net, 'n', cellRight);
        ws[`E${curRow}`].z = '#,##0.00';

        curRow++;
      });

      // Total Row — calculated from filtered (non-discounted) items only (Qty total removed)
      setCell(`A${curRow}`, '', 's', totalStyle);
      setCell(`B${curRow}`, '', 's', totalStyle);
      setCell(`C${curRow}`, '', 's', totalStyle); // Qty total removed!

      // Total label inside Unit Price column (D)
      setCell(`D${curRow}`, 'Total QR:', 's', {
        ...totalStyle,
        alignment: { horizontal: 'right', vertical: 'center' }
      });

      // Grand Total (E) — sum of filtered items net only (NO QR text!)
      const grandTotal = filteredItems.reduce((s, r) => {
        const qty = r.quantity ?? 0;
        const rate = r.rate ?? r.sellingPrice ?? 0;
        const gross = Math.round(qty * rate * 100) / 100;
        const discPct = Number(r.discountPercentage ?? r.discountPercent ?? 0);
        const discAmt = Number(
          r.discountAmount !== undefined && r.discountAmount !== null && (discPct === 0 || r.discountAmount > 0)
            ? r.discountAmount
            : (gross * discPct / 100)
        );
        const net = Math.round((gross - discAmt) * 100) / 100;
        return s + net;
      }, 0);

      setCell(`E${curRow}`, grandTotal, 'n', {
        ...totalStyle,
        alignment: { horizontal: 'right', vertical: 'center' }
      });
      ws[`E${curRow}`].z = '#,##0.00';

      curRow++; // Leave a blank row after Total
      curRow++;

      // Footer - Notes
      setCell(`A${curRow}`, 'Note: We removed Collecting needle and Tubes.', 's', footerLabelStyle);

      curRow += 2;
      // Footer - Labels
      setCell(`A${curRow}`, `Trainer Name: ${trainerName}`, 's', footerLabelStyle);
      setCell(`D${curRow}`, 'Veterinarian name: ', 's', footerLabelStyle);

      curRow += 2;
      // Footer - Signatures
      setCell(`A${curRow}`, 'Signature :', 's', footerLabelStyle);
      setCell(`D${curRow}`, 'Signature :', 's', footerLabelStyle);

      // Columns Width — 5 columns (no Doc No, no Discount)
      ws['!cols'] = [
        { wch: 14 }, // Date
        { wch: 48 }, // Description of Items
        { wch: 10 }, // Qty
        { wch: 14 }, // Unit Price
        { wch: 16 }  // Net Total
      ];

      // Merges — A1:E1
      ws['!merges'] = [
        { s: { r: 0, c: 0 }, e: { r: 0, c: 4 } } // A1:E1
      ];

      // Range limits
      ws['!ref'] = `A1:E${curRow}`;

      // Row Heights
      const rowsHeight = [
        { hpt: 30 }, // Title
        { hpt: 25 }, // Header
        ...Array.from({ length: filteredItems.length }).map(() => ({ hpt: 20 })), // Data
        { hpt: 22 }  // Total
      ];
      ws['!rows'] = rowsHeight;

      XLSXStyle.utils.book_append_sheet(wb, ws, finalSheetName);
    });

    // Write workbook to file
    const wbout = XLSXStyle.write(wb, { bookType: 'xlsx', type: 'binary' });
    const s2ab = (s) => {
      const buf = new ArrayBuffer(s.length);
      const view = new Uint8Array(buf);
      for (let i = 0; i < s.length; i++) view[i] = s.charCodeAt(i) & 0xFF;
      return buf;
    };

    saveAs(
      new Blob([s2ab(wbout)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
      `monthly-report-${monthlyYear}-${monthlyMonth}.xlsx`
    );

    showAlert('Premium Excel report exported successfully! 📊', 'success');
  };


  const exportMonthlyPdf = () => {
    if (monthlyData.length === 0) { showAlert('No data to export', 'error'); return; }

    // Group monthlyData by location, matching Excel and Print
    const groups = {};
    monthlyData.forEach((row) => {
      // EXCLUDE products with discount > 0%
      const qty = row.quantity ?? 0;
      const rate = row.rate ?? row.sellingPrice ?? 0;
      const gross = Math.round(qty * rate * 100) / 100;
      const discPct = Number(row.discountPercentage ?? row.discountPercent ?? 0);
      const discAmt = Number(
        row.discountAmount !== undefined && row.discountAmount !== null && (discPct === 0 || row.discountAmount > 0)
          ? row.discountAmount
          : (gross * discPct / 100)
      );
      if (discPct > 0 || discAmt > 0) return;

      const locKey = row.locationId || 'default';
      if (!groups[locKey]) {
        groups[locKey] = [];
      }
      groups[locKey].push(row);
    });

    const groupKeys = Object.keys(groups);
    if (groupKeys.length === 0) {
      showAlert('No non-discounted products to export in PDF', 'error');
      return;
    }

    const doc = new jsPDF({ orientation: 'portrait' });
    const monthName = moment().month(parseInt(monthlyMonth, 10) - 1).format('MMMM');
    const lastDay = moment(`${monthlyYear}-${monthlyMonth}`, 'YYYY-MM').daysInMonth();
    const dateRangeStr = `from 1 ${monthName} ${monthlyYear} to ${lastDay} ${monthName} ${monthlyYear}`;

    groupKeys.forEach((locKey, gIdx) => {
      if (gIdx > 0) {
        doc.addPage();
      }

      const locItems = groups[locKey];
      const sample = locItems[0];
      const locName = sample.locationName || 'Monthly Report';
      const trainerName = sample.trainerName || '';
      const personInfo = (trainerName || '').toUpperCase();
      const titleText = `MEDICINE DELIVERED TO ${(locName || '').toUpperCase()} ${personInfo ? `( ${personInfo}) ` : ''}${dateRangeStr}`;

      const pageWidth = doc.internal.pageSize.getWidth();
      const pageMargin = 14;
      const contentWidth = pageWidth - (pageMargin * 2);

      // Title Banner (Yellow background, centered bold text, black border)
      doc.setFillColor(255, 255, 0); // Yellow
      doc.setDrawColor(0, 0, 0);
      doc.rect(pageMargin, 12, contentWidth, 8, 'FD');
      doc.setFontSize(8.5);
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(0, 0, 0);
      doc.text(titleText, pageWidth / 2, 17.5, { align: 'center', maxWidth: contentWidth - 4 });

      const exportLocItems = [...locItems].reverse();
      const tableData = exportLocItems.map((item) => {
        const qty = item.quantity ?? 0;
        const rate = item.rate ?? item.sellingPrice ?? 0;
        const gross = Math.round(qty * rate * 100) / 100;
        const discPct = Number(item.discountPercentage ?? item.discountPercent ?? 0);
        const discAmt = Number(
          item.discountAmount !== undefined && item.discountAmount !== null && (discPct === 0 || item.discountAmount > 0)
            ? item.discountAmount
            : (gross * discPct / 100)
        );
        const net = Math.round((gross - discAmt) * 100) / 100;

        return [
          item.date ? moment(item.date).format('DD-MM-YYYY') : '',
          formatMonthlyItemName(item),
          qty,
          rate.toFixed(2),
          net.toFixed(2)
        ];
      });

      const grandTotal = locItems.reduce((s, r) => {
        const gross = Number(r.grossAmount ?? ((r.quantity ?? 0) * (r.rate ?? 0)));
        const net = Number(
          r.netTotal !== undefined && r.netTotal !== null
            ? r.netTotal
            : r.netAmount !== undefined && r.netAmount !== null
              ? r.netAmount
              : r.totalAmount !== undefined && r.totalAmount !== null
                ? r.totalAmount
                : gross
        );
        return s + net;
      }, 0);

      // Bottom Total Row — only Net Total total, no QR text, no Qty total
      const footData = [
        ['', '', '', 'Total:', grandTotal.toFixed(2)]
      ];

      doc.autoTable({
        head: [['Date', 'Description of Items', 'Qty', 'Unit Price', 'Net Total']],
        body: tableData,
        foot: footData,
        startY: 23,
        margin: { left: pageMargin, right: pageMargin },
        styles: {
          fontSize: 8.5,
          cellPadding: 2.5,
          lineColor: [0, 0, 0],
          lineWidth: 0.1,
          textColor: [0, 0, 0]
        },
        headStyles: {
          fillColor: [242, 242, 242],
          textColor: [0, 0, 0],
          fontStyle: 'bold',
          halign: 'center'
        },
        footStyles: {
          fillColor: [255, 255, 0], // Yellow
          textColor: [0, 0, 0],
          fontStyle: 'bold'
        },
        columnStyles: {
          0: { halign: 'center', cellWidth: 26 }, // Date
          1: { halign: 'left' },                  // Description of Items
          2: { halign: 'center', cellWidth: 16 }, // Qty
          3: { halign: 'right', cellWidth: 24 },  // Unit Price
          4: { halign: 'right', cellWidth: 26 }   // Net Total
        },
        didParseCell: (data) => {
          if (data.section === 'foot') {
            if (data.column.index === 3) {
              data.cell.styles.halign = 'right';
            } else if (data.column.index === 4) {
              data.cell.styles.halign = 'right';
              data.cell.styles.fontStyle = 'bold';
            }
          }
        }
      });

      const finalY = (doc.lastAutoTable?.finalY || 100) + 8;
      doc.setFontSize(8.5);
      doc.setFont('helvetica', 'bold');
      doc.text('Note: We removed Collecting needle and Tubes.', pageMargin, finalY);

      const sigY1 = finalY + 12;
      doc.text(`Trainer Name: ${trainerName}`, pageMargin, sigY1);
      doc.text('Veterinarian name:', pageMargin + 100, sigY1);

      const sigY2 = sigY1 + 10;
      doc.text('Signature :', pageMargin, sigY2);
      doc.text('Signature :', pageMargin + 100, sigY2);
    });

    doc.save(`monthly-report-${monthlyYear}-${monthlyMonth}.pdf`);
    showAlert('PDF exported successfully! 📄', 'success');
  };



  const exportSummaryExcel = () => {
    if (orderedReportData.length === 0) { showAlert('No data to export', 'error'); return; }

    const XLSXStyle = require('xlsx-js-style');

    // Create the workbook
    const wb = XLSXStyle.utils.book_new();

    // Column widths
    const cols = [
      { wch: 10 }, // Sr. No.
      { wch: 55 }, // Location/Trainer
      { wch: 24 }  // Grand Total
    ];

    // Data structures for rows
    const ws = {};

    // Custom cell styles
    const titleStyle = {
      font: { name: 'Calibri', sz: 14, bold: true, color: { rgb: "1F4E79" } },
      alignment: { horizontal: 'center', vertical: 'center' }
    };

    const headerStyle = {
      font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: "1F4E79" } },
      alignment: { horizontal: 'center', vertical: 'center' },
      fill: { fgColor: { rgb: "D9E1F2" } },
      border: {
        top: { style: 'thin', color: { rgb: '000000' } },
        bottom: { style: 'thin', color: { rgb: '000000' } },
        left: { style: 'thin', color: { rgb: '000000' } },
        right: { style: 'thin', color: { rgb: '000000' } }
      }
    };

    const dataStyle = {
      font: { name: 'Calibri', sz: 11, color: { rgb: "800000" } }, // Maroon
      alignment: { horizontal: 'center', vertical: 'center' },
      border: {
        top: { style: 'thin', color: { rgb: '000000' } },
        bottom: { style: 'thin', color: { rgb: '000000' } },
        left: { style: 'thin', color: { rgb: '000000' } },
        right: { style: 'thin', color: { rgb: '000000' } }
      }
    };

    const centerStyle = {
      font: { name: 'Calibri', sz: 11, color: { rgb: "000000" } }, // Black
      alignment: { horizontal: 'center', vertical: 'center' },
      border: {
        top: { style: 'thin', color: { rgb: '000000' } },
        bottom: { style: 'thin', color: { rgb: '000000' } },
        left: { style: 'thin', color: { rgb: '000000' } },
        right: { style: 'thin', color: { rgb: '000000' } }
      }
    };

    const amountStyle = {
      font: { name: 'Calibri', sz: 11, color: { rgb: "000000" } }, // Black
      alignment: { horizontal: 'center', vertical: 'center' },
      border: {
        top: { style: 'thin', color: { rgb: '000000' } },
        bottom: { style: 'thin', color: { rgb: '000000' } },
        left: { style: 'thin', color: { rgb: '000000' } },
        right: { style: 'thin', color: { rgb: '000000' } }
      }
    };

    const srNoStyle = {
      font: { name: 'Calibri', sz: 11, color: { rgb: "000000" } }, // Black
      alignment: { horizontal: 'center', vertical: 'center' },
      border: {
        top: { style: 'thin', color: { rgb: '000000' } },
        bottom: { style: 'thin', color: { rgb: '000000' } },
        left: { style: 'thin', color: { rgb: '000000' } },
        right: { style: 'thin', color: { rgb: '000000' } }
      }
    };

    const totalRowStyle = {
      font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: "800000" } }, // Maroon
      alignment: { horizontal: 'center', vertical: 'center' },
      fill: { fgColor: { rgb: "C2D69B" } }, // Light green/olive
      border: {
        top: { style: 'thin', color: { rgb: '000000' } },
        bottom: { style: 'thin', color: { rgb: '000000' } },
        left: { style: 'thin', color: { rgb: '000000' } },
        right: { style: 'thin', color: { rgb: '000000' } }
      }
    };

    // Helper helper to write cells
    const setCell = (cellRef, val, type, style) => {
      ws[cellRef] = { v: val, t: type, s: style };
    };

    // A1: Center Title
    setCell('A1', summaryReportTitle, 's', titleStyle);
    ws['B1'] = { s: titleStyle };
    ws['C1'] = { s: titleStyle };

    // A2:C2 headers
    setCell('A2', 'Sr. No', 's', headerStyle);
    setCell('B2', 'Name of Farm', 's', headerStyle);
    setCell('C2', 'Grand Total', 's', headerStyle);

    // Data rows starting at row 3 (0-indexed: row 2)
    let curRow = 2; // index 2 represents Excel row 3
    orderedReportData.forEach((row, idx) => {
      const rowNum = curRow + 1;
      setCell(`A${rowNum}`, idx + 1, 'n', srNoStyle);
      setCell(`B${rowNum}`, row.locationName || '', 's', dataStyle);

      if (row.hasRecords) {
        setCell(`C${rowNum}`, row.grandTotal, 'n', amountStyle);
        ws[`C${rowNum}`].z = '" "#,##0.00';
      } else {
        setCell(`C${rowNum}`, '-', 's', centerStyle);
      }
      curRow++;
    });

    // Total Row
    const totalRowIdx = curRow; // 0-indexed
    const totalRowNum = totalRowIdx + 1; // 1-indexed
    setCell(`A${totalRowNum}`, 'Total', 's', totalRowStyle);
    ws[`B${totalRowNum}`] = { s: totalRowStyle };

    setCell(`C${totalRowNum}`, summaryGrandTotal, 'n', totalRowStyle);
    ws[`C${totalRowNum}`].z = '"QR "#,##0.00';

    // Merges
    ws['!merges'] = [
      { s: { r: 0, c: 0 }, e: { r: 0, c: 2 } }, // A1:C1
      { s: { r: totalRowIdx, c: 0 }, e: { r: totalRowIdx, c: 1 } } // A{Total}:B{Total}
    ];

    // Spacing before Submitted By (leave 2 blank rows for spacing)
    const submittedByLabelRowNum = totalRowNum + 3;
    const submittedByNameRowNum = submittedByLabelRowNum + 1;

    const submittedByLabelRowIdx = submittedByLabelRowNum - 1;
    const submittedByNameRowIdx = submittedByNameRowNum - 1;

    const submittedByLabelStyle = {
      font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: "000000" } },
      alignment: { horizontal: 'right', vertical: 'center' }
    };
    const submittedByNameStyle = {
      font: { name: 'Calibri', sz: 11, color: { rgb: "000000" } },
      alignment: { horizontal: 'right', vertical: 'center' }
    };

    setCell(`B${submittedByLabelRowNum}`, 'Submitted By:', 's', submittedByLabelStyle);
    ws[`C${submittedByLabelRowNum}`] = { s: submittedByLabelStyle };

    setCell(`B${submittedByNameRowNum}`, submittedByName, 's', submittedByNameStyle);
    ws[`C${submittedByNameRowNum}`] = { s: submittedByNameStyle };

    ws['!merges'].push(
      { s: { r: submittedByLabelRowIdx, c: 1 }, e: { r: submittedByLabelRowIdx, c: 2 } },
      { s: { r: submittedByNameRowIdx, c: 1 }, e: { r: submittedByNameRowIdx, c: 2 } }
    );

    // Rows height definition
    ws['!rows'] = [
      { hpt: 30 }, // Row 1: Title
      { hpt: 25 }, // Row 2: Header
      ...Array.from({ length: orderedReportData.length }).map(() => ({ hpt: 20 })), // Data rows
      { hpt: 22 }, // Total row
      { hpt: 15 }, // Blank spacing row 1
      { hpt: 15 }, // Blank spacing row 2
      { hpt: 20 }, // Submitted By label row
      { hpt: 20 }  // Submitted By name row
    ];

    // Columns width definition
    ws['!cols'] = cols;

    // Range limits
    ws['!ref'] = `A1:C${submittedByNameRowNum}`;

    XLSXStyle.utils.book_append_sheet(wb, ws, 'Summary Report');

    // Write file out
    const wbout = XLSXStyle.write(wb, { bookType: 'xlsx', type: 'binary' });
    const s2ab = (s) => {
      const buf = new ArrayBuffer(s.length);
      const view = new Uint8Array(buf);
      for (let i = 0; i < s.length; i++) view[i] = s.charCodeAt(i) & 0xFF;
      return buf;
    };

    saveAs(
      new Blob([s2ab(wbout)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
      `summary-report-${moment().format('YYYY-MM-DD')}.xlsx`
    );

    showAlert('Excel exported with premium styles successfully! 📊', 'success');
  };

  const exportSummaryPdf = () => {
    if (orderedReportData.length === 0) { showAlert('No data to export', 'error'); return; }
    const doc = new jsPDF();
    doc.setFontSize(14);
    doc.text('Summary Report', 14, 15);
    doc.setFontSize(10);
    doc.text(`${summaryFilters.startDate} to ${summaryFilters.endDate}`, 14, 22);

    const tableData = orderedReportData.map((row, idx) => [
      idx + 1,
      row.locationName || '',
      row.hasRecords ? `QR ${(row.grandTotal ?? 0).toFixed(2)}` : '-'
    ]);

    tableData.push([
      '',
      'Total',
      ` ${summaryGrandTotal.toFixed(2)}`
    ]);

    doc.autoTable({
      head: [['Sr. No', 'Name of Farm', 'Grand Total']],
      body: tableData,
      startY: 28,
      styles: { fontSize: 9 }
    });
    doc.save(`summary-report-${moment().format('YYYY-MM-DD')}.pdf`);
    showAlert('PDF exported', 'success');
  };

  const monthlyPrintGroups = useMemo(() => {
    if (activeTab !== TAB_MONTHLY || monthlyData.length === 0) return {};
    const groups = {};
    monthlyData.forEach((row) => {
      // PRINT: exclude products with discount > 0%
      const qty = row.quantity ?? 0;
      const rate = row.rate ?? row.sellingPrice ?? 0;
      const gross = Math.round(qty * rate * 100) / 100;
      const discPct = Number(row.discountPercentage ?? row.discountPercent ?? 0);
      const discAmt = Number(
        row.discountAmount !== undefined && row.discountAmount !== null && (discPct === 0 || row.discountAmount > 0)
          ? row.discountAmount
          : (gross * discPct / 100)
      );
      if (discPct > 0 || discAmt > 0) return; // skip discounted products in print

      const locKey = row.locationId || 'default';
      if (!groups[locKey]) {
        groups[locKey] = [];
      }
      groups[locKey].push(row);
    });
    return groups;
  }, [monthlyData, activeTab]);

  const monthName = useMemo(() => {
    if (!monthlyMonth) return '';
    return moment().month(parseInt(monthlyMonth, 10) - 1).format('MMMM');
  }, [monthlyMonth]);

  const lastDayInMonth = useMemo(() => {
    if (!monthlyYear || !monthlyMonth) return 30;
    return moment(`${monthlyYear}-${monthlyMonth}`, 'YYYY-MM').daysInMonth();
  }, [monthlyYear, monthlyMonth]);

  const handlePrint = () => {
    if (activeTab === TAB_SUMMARY && orderedReportData.length === 0) {
      showAlert('No data to print', 'error');
      return;
    }
    window.print();
  };

  const tabs = useMemo(() => {
    const allTabs = [
      { id: TAB_STOCK_IN, label: 'Stock-In Report', icon: <ArrowDownToLine className="h-4 w-4" /> },
      { id: TAB_STOCK_OUT, label: 'Stock-Out Report', icon: <ArrowUpFromLine className="h-4 w-4" /> },
      { id: TAB_MONTHLY, label: 'Monthly Report', icon: <Calendar className="h-4 w-4" /> },
      { id: TAB_SUMMARY, label: 'Summary Report', icon: <PieChart className="h-4 w-4" /> },
      { id: TAB_STOCK_ADJUSTMENT_HISTORY, label: 'Stock Adjustment History', icon: <FileText className="h-4 w-4" /> },
      { id: TAB_AVERAGE_PRICE, label: 'Average Price', icon: <Calculator className="h-4 w-4" /> },
    ];
    if (isUserRole()) {
      return allTabs.filter((t) => t.id !== TAB_STOCK_ADJUSTMENT_HISTORY);
    }
    return allTabs;
  }, []);

  return (
    <div className="reports-page ph-page w-full space-y-6">
      <div className="reports-content space-y-5 w-full">
        <PageHeader
          title="Clinical Intelligence & Reports"
          subtitle="Audit-ready procurement, dispensing, financial, and inventory analytics"
          badge={
            <Badge variant="teal" className="ml-2 font-mono">
              6 Analytical Views
            </Badge>
          }
        />

        {alert.show && (
          <div className={`reports-alert ${alert.type}`}>{alert.message}</div>
        )}

        <div className="reports-tabs">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`reports-tab ${activeTab === tab.id ? 'active' : ''}`}
              onClick={() => setActiveTab(tab.id)}
            >
              {tab.icon}
              {tab.label}
            </button>
          ))}
        </div>

        {activeTab === TAB_STOCK_IN && (
          <StockInReport
            suppliers={suppliers}
            datePresets={datePresets}
            applyDatePreset={(p) => applyDatePreset(p, TAB_STOCK_IN)}
            filters={stockInFilters}
            setFilters={setStockInFilters}
            productSearch={stockInProductSearch}
            setProductSearch={setStockInProductSearch}
            productsFiltered={stockInProductsFiltered}
            products={products}
            getProductName={getProductName}
            toggleProduct={toggleStockInProduct}
            loading={loading}
            onFetch={fetchStockInReport}
            onClearFilters={clearStockInFilters}
            data={stockInData}
            kpis={stockInKpis}
            chartData={stockInChartData}
            chartType={stockInChartType}
            setChartType={setStockInChartType}
            tableSearch={stockInSearch}
            setTableSearch={setStockInSearch}
            filtered={stockInFiltered}
            paginated={stockInPaginated}
            page={stockInPage}
            setPage={setStockInPage}
            pageSize={stockInPageSize}
            setPageSize={setStockInPageSize}
            onExportExcel={exportStockInExcel}
            onExportPdf={exportStockInPdf}
            onPrint={handlePrint}
            isAdmin={isAdmin}
          />
        )}

        {activeTab === TAB_STOCK_OUT && (
          <StockOutReport
            datePresets={datePresets}
            applyDatePreset={(p) => applyDatePreset(p, TAB_STOCK_OUT)}
            filters={stockOutFilters}
            setFilters={setStockOutFilters}
            productSearch={stockOutProductSearch}
            setProductSearch={setStockOutProductSearch}
            productsFiltered={stockOutProductsFiltered}
            products={products}
            getProductName={getProductName}
            toggleProduct={toggleStockOutProduct}
            locations={locations}
            loading={loading}
            onFetch={fetchStockOutReport}
            onClearFilters={clearStockOutFilters}
            data={stockOutData}
            kpis={stockOutKpis}
            chartData={stockOutChartData}
            chartType={stockOutChartType}
            setChartType={setStockOutChartType}
            tableSearch={stockOutSearch}
            setTableSearch={setStockOutSearch}
            filtered={stockOutFiltered}
            paginated={stockOutPaginated}
            page={stockOutPage}
            setPage={setStockOutPage}
            pageSize={stockOutPageSize}
            setPageSize={setStockOutPageSize}
            onExportExcel={exportStockOutExcel}
            onExportPdf={exportStockOutPdf}
            onPrint={handlePrint}
            isAdmin={isAdmin}
          />
        )}

        {activeTab === TAB_MONTHLY && (
          <MonthlyReport
            locations={locations}
            locationIds={monthlyLocationIds}
            setLocationIds={setMonthlyLocationIds}
            trainer={monthlyTrainer}
            setTrainer={setMonthlyTrainer}
            trainerOptions={trainerOptions}
            doctor={monthlyDoctor}
            setDoctor={setMonthlyDoctor}
            month={monthlyMonth}
            setMonth={setMonthlyMonth}
            year={monthlyYear}
            setYear={setMonthlyYear}
            yearOptions={yearOptions}
            loading={loading}
            hasFetched={monthlyHasFetched}
            data={monthlyData}
            kpis={monthlyKpis}
            tableSearch={monthlySearch}
            setTableSearch={setMonthlySearch}
            filtered={monthlyFiltered}
            paginated={monthlyPaginated}
            page={monthlyPage}
            setPage={setMonthlyPage}
            pageSize={monthlyPageSize}
            setPageSize={setMonthlyPageSize}
            onFetch={applyMonthlyReport}
            onClearFilters={clearMonthlyFilters}
            onExportExcel={exportMonthlyExcel}
            onExportPdf={exportMonthlyPdf}
            onPrint={handlePrint}
          />
        )}

        {activeTab === TAB_SUMMARY && (
          <SummaryReport
            locations={locations}
            filters={summaryFilters}
            setFilters={setSummaryFilters}
            loading={loading}
            hasFetched={summaryHasFetched}
            data={orderedReportData}
            grandTotalSum={summaryGrandTotal}
            onFetch={applySummaryReport}
            onClearFilters={clearSummaryFilters}
            onExportExcel={exportSummaryExcel}
            onExportPdf={exportSummaryPdf}
            onPrint={handlePrint}
          />
        )}

        {!isUserRole() && activeTab === TAB_STOCK_ADJUSTMENT_HISTORY && (
          <StockAdjustmentHistoryReport
            filters={stockAdjustmentHistoryFilters}
            setFilters={setStockAdjustmentHistoryFilters}
            products={products}
            loading={loading}
            onFetch={fetchStockAdjustmentHistory}
            onClearFilters={() => {
              setStockAdjustmentHistoryFilters({ date: '', docNo: '', productId: [] });
              setStockAdjustmentHistoryData([]);
              setStockAdjustmentHistoryPage(1);
            }}
            data={stockAdjustmentHistoryData}
            filtered={stockAdjustmentHistoryFiltered}
            paginated={stockAdjustmentHistoryPaginated}
            page={stockAdjustmentHistoryPage}
            setPage={setStockAdjustmentHistoryPage}
            pageSize={stockAdjustmentHistoryPageSize}
            setPageSize={setStockAdjustmentHistoryPageSize}
          />
        )}

        {activeTab === TAB_AVERAGE_PRICE && (
          <AveragePriceReport
            data={averagePriceData}
            loading={loading}
            onFetch={fetchAveragePriceReport}
            onExportExcel={exportAveragePriceExcel}
            onExportPdf={exportAveragePricePdf}
            onPrint={handlePrint}
          />
        )}

        {!loading &&
          ((activeTab === TAB_STOCK_IN && stockInData.length === 0) ||
            (activeTab === TAB_STOCK_OUT && stockOutData.length === 0) ||
            (!isUserRole() && activeTab === TAB_STOCK_ADJUSTMENT_HISTORY && stockAdjustmentHistoryData.length === 0)) && (
            <div className="reports-card">
              <div className="reports-empty">
                <FileText />
                <p>Apply filters and load report to see data</p>
              </div>
            </div>
          )}
      </div>

      {/* Monthly Report Custom Print Area */}
      {activeTab === TAB_MONTHLY && monthlyData.length > 0 && Object.keys(monthlyPrintGroups).length > 0 && (
        <div className="monthly-report-print-area">
          {Object.keys(monthlyPrintGroups).map((locKey) => {
            const locItems = monthlyPrintGroups[locKey];
            const sample = locItems[0];
            const locName = sample.locationName || 'Monthly Report';
            const trainerName = sample.trainerName || '';
            const personInfo = (trainerName || '').toUpperCase();

            const titleText = `MEDICINE DELIVERED TO ${(locName || '').toUpperCase()} ${personInfo ? `( ${personInfo}) ` : ''}from 1 ${monthName} ${monthlyYear} to ${lastDayInMonth} ${monthName} ${monthlyYear}`;

            // All items in print are non-discounted, so net = gross
            const grandTotal = locItems.reduce((s, r) => {
              const gross = Number(r.grossAmount ?? ((r.quantity ?? 0) * (r.rate ?? 0)));
              const net = Number(
                r.netTotal !== undefined && r.netTotal !== null
                  ? r.netTotal
                  : r.netAmount !== undefined && r.netAmount !== null
                    ? r.netAmount
                    : r.totalAmount !== undefined && r.totalAmount !== null
                      ? r.totalAmount
                      : gross
              );
              return s + net;
            }, 0);

            return (
              <div key={locKey} className="print-location-page">
                <div className="print-report-title">{titleText}</div>
                <table className="print-report-table">
                  <thead>
                    <tr className='print-table-head'>
                      <th style={{ width: '15%' }}>Date</th>
                      <th style={{ width: '53%' }}>Description of Items</th>
                      <th style={{ width: '8%' }}>Qty</th>
                      <th style={{ width: '12%' }}>Unit Price</th>
                      <th style={{ width: '12%' }}>Net Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...locItems].reverse().map((item, idx) => {
                      const qty = item.quantity ?? 0;
                      const rate = item.rate ?? item.sellingPrice ?? 0;
                      const gross = Math.round(qty * rate * 100) / 100;
                      const discPct = Number(item.discountPercentage ?? item.discountPercent ?? 0);
                      const discAmt = Number(
                        item.discountAmount !== undefined && item.discountAmount !== null && (discPct === 0 || item.discountAmount > 0)
                          ? item.discountAmount
                          : (gross * discPct / 100)
                      );
                      const net = Math.round((gross - discAmt) * 100) / 100;

                      return (
                        <tr key={item._id || idx}>
                          <td className="col-center">{item.date ? moment(item.date).format('DD-MM-YYYY') : ''}</td>
                          <td className="col-left">{formatMonthlyItemName(item)}</td>
                          <td className="col-center">{qty}</td>
                          <td className="col-center">{rate.toFixed(2)}</td>
                          <td className="col-center font-bold">{net.toFixed(2)}</td>
                        </tr>
                      );
                    })}
                    <tr className="print-total-row">
                      <td className="col-center"></td>
                      <td className="col-left"></td>
                      <td className="col-center"></td>
                      <td className="col-center font-bold">Total QR:</td>
                      <td className="col-center font-bold">{grandTotal.toFixed(2)}</td>
                    </tr>
                  </tbody>
                </table>
                <div className="print-report-footer">
                  <div className="print-note-line">Note: We removed Collecting needle and Tubes</div>
                  <div className="print-signatures-grid">
                    <div className="print-sig-col">
                      <div className="print-sig-label">Trainer Name: {trainerName}</div>
                      <div className="print-sig-line">Signature :</div>
                    </div>
                    <div className="print-sig-col">
                      <div className="print-sig-label">Veterinarian name: </div>
                      <div className="print-sig-line">Signature :</div>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}



      {/* Stock-Out (Issued Products) Report Custom Print Area */}
      {activeTab === TAB_STOCK_OUT && stockOutData.length > 0 && (
        <div className="stockout-report-print-area">
          <div className="print-location-page">
            <div className="print-report-title">Issued Products Report (Stock-Out)</div>
            <table className="print-report-table">
              <thead>
                <tr>
                  <th style={{ width: '5%' }}>#</th>
                  <th style={{ width: '12%' }}>Date</th>
                  <th style={{ width: '12%' }}>Doc No</th>
                  <th style={{ width: '26%' }}>Product Name</th>
                  <th style={{ width: '15%' }}>Location</th>
                  <th style={{ width: '15%' }}>Doctor</th>
                  <th style={{ width: '7%' }}>Qty</th>
                  {isAdmin && <th style={{ width: '8%' }}>Total</th>}
                </tr>
              </thead>
              <tbody>
                {[...stockOutData].reverse().map((row, i) => {
                  const total = (row.quantity ?? 0) * (row.sellingPrice ?? 0);
                  return (
                    <tr key={row._id || i}>
                      <td className="col-center">{i + 1}</td>
                      <td className="col-center">{row.date ? moment(row.date).format('DD/MM/YYYY') : (row.createdAt ? moment(row.createdAt).format('DD/MM/YYYY') : '-')}</td>
                      <td className="col-center">{row.docNo ?? '-'}</td>
                      <td className="col-left">{row.productId?.name || '-'}</td>
                      <td className="col-left">{row.location?.name || '-'}</td>
                      <td className="col-left">{row.location?.doctorName || '-'}</td>
                      <td className="col-center">{(row.quantity ?? 0).toLocaleString()}</td>
                      {isAdmin && <td className="col-right">{total.toFixed(2)}</td>}
                    </tr>
                  );
                })}
                {isAdmin && (
                  <tr className="print-total-row">
                    <td colSpan="6" className="col-right">Total:</td>
                    <td className="col-center">
                      {stockOutData.reduce((s, r) => s + (r.quantity ?? 0), 0).toLocaleString()}
                    </td>
                    <td className="col-right">
                      {stockOutData.reduce((s, r) => s + ((r.quantity ?? 0) * (r.sellingPrice ?? 0)), 0).toFixed(2)}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Summary Report Custom Print Area */}
      {activeTab === TAB_SUMMARY && orderedReportData.length > 0 && (
        <div className="summary-report-print-area">
          <div className="print-summary-card">
            <div className="print-summary-title">
              {summaryReportTitle}
            </div>

            <table className="print-summary-table">
              <thead>
                <tr>
                  <th style={{ width: '12%' }}>Sr. No</th>
                  <th style={{ width: '58%' }}>Name of Farm</th>
                  <th style={{ width: '30%' }}>Grand Total</th>
                </tr>
              </thead>
              <tbody>
                {orderedReportData.map((row, idx) => (
                  <tr key={row.locationId || idx}>
                    <td className="col-sr">{idx + 1}</td>
                    <td className="col-location">
                      <span className="location-name">{row.locationName}</span>
                      {/* {row.doctorName && <span className="doctor-name"> ({row.doctorName})</span>} */}
                    </td>
                    <td className="col-total">
                      {row.hasRecords ? ` ${(row.grandTotal ?? 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '-'}
                    </td>
                  </tr>
                ))}
                <tr className="print-summary-total-row">
                  <td colSpan={2} className="col-total-label">Total</td>
                  <td className="col-total col-total-amount">
                    QR {summaryGrandTotal.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </td>
                </tr>
              </tbody>
            </table>

            <div className="print-summary-footer">
              <div className="print-summary-submitted-by">
                <div className="submitted-by-label">Submitted By:</div>
                <div className="submitted-by-name">{submittedByName}</div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default Reports;
