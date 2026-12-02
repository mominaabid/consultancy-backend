import mysql from "mysql2/promise";
import dotenv from "dotenv";

dotenv.config();

const masterDb = mysql.createPool({
  host: process.env.MASTER_DB_HOST || "localhost",
  port: Number(process.env.MASTER_DB_PORT) || 3306,
  user: process.env.MASTER_DB_USER || "",
  password: process.env.MASTER_DB_PASSWORD || "",
  database: process.env.MASTER_DB_NAME || "",
  waitForConnections: true,
  connectionLimit: Math.max(1, Number(process.env.MASTER_DB_CONNECTION_LIMIT || 5)),
  queueLimit: 50,
  charset: "utf8mb4",
});

export default masterDb;
