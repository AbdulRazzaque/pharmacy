import React, { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { Navigate } from 'react-router-dom';
import axios from 'axios';
import moment from 'moment';
import { getToken, getUserInfo, isSuperAdminRole } from '../../utils/auth';
import { Button } from '../../components/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '../../components/ui/card';
import { Input } from '../../components/ui/input';
import { Label } from '../../components/ui/label';
import { Select } from '../../components/ui/select';
import { Alert, AlertTitle, AlertDescription } from '../../components/ui/alert';
import { 
  Table, 
  TableBody, 
  TableCell, 
  TableHead, 
  TableHeader, 
  TableRow 
} from '../../components/ui/table';
import { ShieldCheck, Trash2, UserPlus, X } from 'lucide-react';

const ROLE_BADGE_STYLES = {
  superadmin: 'bg-purple-100 text-purple-800 border border-purple-200',
  admin: 'bg-blue-100 text-blue-800',
  user: 'bg-gray-100 text-gray-800'
};

const ROLE_LABELS = {
  superadmin: 'superadmin',
  admin: 'admin',
  user: 'user'
};

const DashboardUsers = () => {
  const [data, setData] = useState([]);
  const [alertState, setAlertState] = useState({ show: false, variant: 'success', title: '', message: '' });
  const [updatingRoleId, setUpdatingRoleId] = useState(null);
  const accessToken = getToken();
  const currentUser = getUserInfo();
  const isSuperAdmin = isSuperAdminRole(currentUser);

  const [arrayId, setArrayId] = useState([]);
  const [flag, setFlag] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const { register, handleSubmit, reset } = useForm();

  const showNotice = (variant, title, message) => {
    setAlertState({ show: true, variant, title, message });
    setTimeout(() => {
      setAlertState((prev) => ({ ...prev, show: false }));
    }, 3500);
  };

  const onSubmit = async (formValues) => {
    try {
      await axios.post(
        `${process.env.REACT_APP_DEVELOPMENT}/api/user/createUser`,
        formValues,
        { headers: { token: `${accessToken}` } }
      );
      getAllData();
      showNotice('success', 'Success!', 'User created successfully!');
      reset();
      setShowForm(false);
    } catch (error) {
      const msg = error?.response?.data || error?.message || 'Failed to create user';
      showNotice('destructive', 'Error', typeof msg === 'string' ? msg : 'Failed to create user');
    }
  };

  const getAllData = () => {
    axios
      .get(`${process.env.REACT_APP_DEVELOPMENT}/api/user`, {
        headers: { token: accessToken }
      })
      .then((res) => {
        setData(res.data.result || []);
      });
  };

  useEffect(() => {
    getAllData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if ((getUserInfo()?.role || '').toLowerCase() === 'user') {
    return <Navigate to="/dashboard" replace />;
  }

  const handleDelete = (id) => {
    if (arrayId.includes(id)) {
      setArrayId(arrayId.filter((i) => i !== id));
    } else {
      setArrayId([...arrayId, id]);
    }
  };

  const handleRoleChange = async (user, newRole) => {
    if (!isSuperAdmin || !user?._id || newRole === user.role) return;
    setUpdatingRoleId(user._id);
    try {
      await axios.put(
        `${process.env.REACT_APP_DEVELOPMENT}/api/user/updateUserRole`,
        { userId: user._id, role: newRole },
        { headers: { token: accessToken } }
      );
      setData((prev) =>
        prev.map((u) => (u._id === user._id ? { ...u, role: newRole } : u))
      );
      showNotice('success', 'Role Updated', `${user.userName}'s role changed to ${newRole}.`);
    } catch (error) {
      const msg = error?.response?.data || error?.message || 'Failed to update user role';
      showNotice('destructive', 'Role Update Failed', typeof msg === 'string' ? msg : 'Failed to update user role');
    } finally {
      setUpdatingRoleId(null);
    }
  };

  return (
    <div className="dashboard-users">
      <div className="page-header">
        <div>
          <h1 className="page-title">User Management</h1>
          <p className="page-subtitle">
            {isSuperAdmin
              ? 'Manage system users and change user roles (Super Admin)'
              : 'Manage system users and their roles'}
          </p>
        </div>
        <Button
          onClick={() => setShowForm(!showForm)}
        >
          {showForm ? <><X className="mr-2 h-4 w-4" /> Cancel</> : <><UserPlus className="mr-2 h-4 w-4" /> Add New User</>}
        </Button>
      </div>

      {alertState.show && (
        <Alert variant={alertState.variant} className="mb-4">
          <AlertTitle>{alertState.title}</AlertTitle>
          <AlertDescription>{alertState.message}</AlertDescription>
        </Alert>
      )}

      {showForm && (
        <Card className="mb-6">
          <CardHeader>
            <CardTitle>Create New User</CardTitle>
            <CardDescription>Add a new user to the system</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmit(onSubmit)} className="space-y-6">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="userName">User Name</Label>
                  <Input
                    {...register('userName', { required: true })}
                    id="userName"
                    placeholder="Enter username"
                    required
                  />
                </div>

                <div className="space-y-2">
                  <Label htmlFor="password">Password</Label>
                  <Input
                    {...register('password', { required: true })}
                    type="password"
                    id="password"
                    placeholder="Enter password"
                    required
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="department">Department</Label>
                  <Select
                    {...register('department')}
                    id="department"
                  >
                    <option value="Pharmacy">Pharmacy</option>
                    <option value="Lab">Lab</option>
                    <option value="Hopsital">Hospital</option>
                    <option value="Cleaner">Cleaner</option>
                  </Select>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="role">User Role</Label>
                  <Select
                    {...register('role')}
                    id="role"
                  >
                    {isSuperAdmin && <option value="superadmin">Super Admin</option>}
                    <option value="admin">Admin</option>
                    <option value="user">User</option>
                  </Select>
                </div>
              </div>

              <Button type="submit" className="w-full md:w-auto">
                Create User
              </Button>
            </form>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <div className="flex flex-col md:flex-row md:items-center md:justify-between">
            <div>
              <CardTitle>All Users</CardTitle>
              <CardDescription>
                {arrayId.length > 0
                  ? `${arrayId.length} user(s) selected`
                  : 'Click on checkboxes to select users'}
              </CardDescription>
            </div>
            {arrayId.length > 0 && (
              <Button
                onClick={() => {
                  if (window.confirm('Are you sure you want to delete selected users?')) {
                    axios
                      .post(
                        `${process.env.REACT_APP_DEVELOPMENT}/api/user/deleteUsers`,
                        { array: arrayId },
                        { headers: { token: accessToken } }
                      )
                      .then((res) => {
                        console.log(res);
                        setArrayId([]);
                        setFlag(!flag);
                        getAllData();
                      });
                  }
                }}
                variant="destructive"
              >
                <Trash2 className="mr-2 h-4 w-4" />
                Delete Selected ({arrayId.length})
              </Button>
            )}
          </div>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-[50px]">Select</TableHead>
                <TableHead>No</TableHead>
                <TableHead>Name</TableHead>
                <TableHead>Department</TableHead>
                <TableHead>Role</TableHead>
                {isSuperAdmin && <TableHead>Change Role</TableHead>}
                <TableHead>Date</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(isSuperAdmin ? data : data.filter((u) => (u.role || '').toLowerCase() !== 'superadmin')).length > 0 ? (
                (isSuperAdmin ? data : data.filter((u) => (u.role || '').toLowerCase() !== 'superadmin')).map((user, index) => {
                  const isSelf = String(currentUser?._id || '') === String(user._id);
                  const disableDelete = isSelf || (!isSuperAdmin && user.role === 'superadmin');
                  return (
                    <TableRow key={user._id}>
                      <TableCell>
                        <input
                          type="checkbox"
                          disabled={disableDelete}
                          checked={arrayId.includes(user._id)}
                          onChange={() => handleDelete(user._id)}
                          className="w-4 h-4 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                        />
                      </TableCell>
                      <TableCell>{index + 1}</TableCell>
                      <TableCell className="font-medium">
                        {user.userName}
                        {isSelf && (
                          <span className="ml-2 text-xs text-muted-foreground">(You)</span>
                        )}
                      </TableCell>
                      <TableCell>{user.department}</TableCell>
                      <TableCell>
                        <span className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium ${
                          ROLE_BADGE_STYLES[user.role] || ROLE_BADGE_STYLES.user
                        }`}>
                          {user.role === 'superadmin' && <ShieldCheck className="h-3 w-3" />}
                          {ROLE_LABELS[user.role] || user.role}
                        </span>
                      </TableCell>
                      {isSuperAdmin && (
                        <TableCell>
                          <Select
                            value={user.role}
                            disabled={updatingRoleId === user._id || isSelf}
                            onChange={(e) => handleRoleChange(user, e.target.value)}
                            className="h-8 w-36 text-xs"
                            aria-label={`Change role for ${user.userName}`}
                          >
                            <option value="superadmin">Super Admin</option>
                            <option value="admin">Admin</option>
                            <option value="user">User</option>
                          </Select>
                        </TableCell>
                      )}
                      <TableCell>
                        {moment.parseZone(user.createdAt).local().format('DD/MM/YY')}
                      </TableCell>
                    </TableRow>
                  );
                })
              ) : (
                <TableRow>
                  <TableCell colSpan={isSuperAdmin ? 7 : 6} className="text-center text-muted-foreground">
                    No users found
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
};

export default DashboardUsers;
